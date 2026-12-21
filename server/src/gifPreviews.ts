import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { isPrivateHost } from './preview.js';

/**
 * Small moving previews of GIFs found on the open web. A web result is the original file, often several megabytes, and a grid shows
 * dozens of them: the server fetches each one once, shrinks it to a 200 px animated WebP and keeps that for a while, so an app loads
 * a few dozen kilobytes instead. The address is signed, so only pictures this server itself found can be asked for.
 */

const MAX_BYTES = 12 * 1024 * 1024;
const MAX_FRAMES = 40;
const MAX_PIXELS = 80_000_000;
const SIDE = 200;
const DISK_BYTES = 200 * 1024 * 1024;
const FAILED_FOR = 10 * 60_000;

export interface GifPreviewOptions {
  dir?: string;
  secret?: string;
  fetch?: typeof fetch;
  clock?: () => number;
  /** Whether an address may be fetched (tests replace it). */
  allowed?: (url: URL) => Promise<boolean>;
  concurrency?: number;
}

export class GifPreviews {
  private dir: string;
  private secret: Buffer;
  private doFetch: typeof fetch;
  private clock: () => number;
  private allowed: (url: URL) => Promise<boolean>;
  private running = 0;
  private waiting: (() => void)[] = [];
  private inflight = new Map<string, Promise<Buffer | null>>();
  private failed = new Map<string, number>();
  private writes = 0;
  private free: number;

  constructor(o: GifPreviewOptions = {}) {
    this.dir = o.dir ?? path.join(os.tmpdir(), 'hearth-gif-previews');
    this.secret = createHash('sha256').update(`gif-previews:${o.secret ?? randomBytes(32).toString('hex')}`).digest();
    this.doFetch = o.fetch ?? fetch;
    this.clock = o.clock ?? Date.now;
    this.allowed = o.allowed ?? (async (u) => !(await isPrivateHost(u.hostname, AbortSignal.timeout(5000))));
    this.free = o.concurrency ?? 4;
  }

  sign(url: string): string {
    return createHmac('sha256', this.secret).update(url).digest('hex').slice(0, 32);
  }

  /** The preview's path on this server for a picture's address. */
  pathFor(url: string): string {
    return `/api/gifs/preview/${this.sign(url)}.webp?u=${encodeURIComponent(url)}`;
  }

  valid(url: string, sig: string): boolean {
    const want = Buffer.from(this.sign(url));
    const got = Buffer.from(sig);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  /** Starts on previews before they are asked for. */
  warm(urls: string[]): void {
    for (const u of urls) void this.get(u);
  }

  /** The preview's bytes, or null when the picture cannot be had. Asking twice at once does the work once. */
  get(url: string): Promise<Buffer | null> {
    const until = this.failed.get(url);
    if (until !== undefined) {
      if (until > this.clock()) return Promise.resolve(null);
      this.failed.delete(url);
    }
    const going = this.inflight.get(url);
    if (going) return going;
    const job = this.load(url)
      .catch(() => null)
      .then((b) => {
        if (!b) {
          this.failed.set(url, this.clock() + FAILED_FOR);
          if (this.failed.size > 2000) this.failed.delete(this.failed.keys().next().value as string);
        }
        return b;
      })
      .finally(() => this.inflight.delete(url));
    this.inflight.set(url, job);
    return job;
  }

  private async load(url: string): Promise<Buffer | null> {
    const file = path.join(this.dir, `${createHash('sha256').update(url).digest('hex')}.webp`);
    try {
      const kept = await fs.promises.readFile(file);
      const now = new Date();
      void fs.promises.utimes(file, now, now).catch(() => {});
      return kept;
    } catch {
      // not made yet
    }
    if (this.running >= this.free) await new Promise<void>((r) => this.waiting.push(r));
    else this.running++;
    try {
      const original = await this.download(url);
      if (!original) return null;
      const small = await shrink(original);
      if (small) await this.keep(file, small);
      return small;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  private async download(raw: string): Promise<Buffer | null> {
    let url = new URL(raw);
    const signal = AbortSignal.timeout(10_000);
    for (let hop = 0; hop < 4; hop++) {
      if (url.protocol !== 'https:' || !(await this.allowed(url))) return null;
      const res = await this.doFetch(url.toString(), { redirect: 'manual', signal, headers: { accept: 'image/webp,image/gif,image/*', 'user-agent': 'Mozilla/5.0 (compatible; Hearth)' } });
      if (res.status >= 300 && res.status < 400) {
        const to = res.headers.get('location');
        await res.body?.cancel();
        if (!to) return null;
        url = new URL(to, url);
        continue;
      }
      if (!res.ok || !res.body || Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
        await res.body?.cancel();
        return null;
      }
      const parts: Uint8Array[] = [];
      let size = 0;
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        size += part.length;
        if (size > MAX_BYTES) return null; // leaving the loop closes the stream
        parts.push(part);
      }
      return Buffer.concat(parts);
    }
    return null;
  }

  private async keep(file: string, bytes: Buffer): Promise<void> {
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
      await fs.promises.writeFile(tmp, bytes);
      await fs.promises.rename(tmp, file);
      if (++this.writes % 50 === 0) await this.trim();
    } catch {
      // no room or no folder: the preview is simply made again next time
    }
  }

  /** The least recently shown previews go once the folder is past its size. */
  private async trim(): Promise<void> {
    const files = await Promise.all(
      (await fs.promises.readdir(this.dir)).map(async (n) => {
        const p = path.join(this.dir, n);
        const s = await fs.promises.stat(p).catch(() => null);
        return { p, at: s?.mtimeMs ?? 0, size: s?.size ?? 0 };
      }),
    );
    let total = files.reduce((n, f) => n + f.size, 0);
    for (const f of files.sort((a, b) => a.at - b.at)) {
      if (total <= DISK_BYTES * 0.8) break;
      await fs.promises.rm(f.p, { force: true });
      total -= f.size;
    }
  }
}

/** At most 40 frames, 200 px on the long side. Anything that is not a picture gives null. */
export async function shrink(bytes: Buffer): Promise<Buffer | null> {
  try {
    const meta = await sharp(bytes).metadata();
    const width = meta.width ?? 0;
    const height = meta.pageHeight ?? meta.height ?? 0;
    if (!width || !height || meta.format === 'svg') return null;
    const pages = Math.min(meta.pages ?? 1, MAX_FRAMES, Math.max(1, Math.floor(MAX_PIXELS / (width * height))));
    return await sharp(bytes, { pages, limitInputPixels: MAX_PIXELS })
      .resize(SIDE, SIDE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 60, effort: 2 })
      .toBuffer();
  } catch {
    return null;
  }
}
