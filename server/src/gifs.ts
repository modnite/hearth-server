import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { GifPreviews } from './gifPreviews.js';
import { UploadLimiter } from './stickers.js';

/**
 * GIF and sticker search for every app, through one Klipy key that only the server holds (setting `klipyKey`). Apps ask
 * GET /api/gifs/search?q=&kind=gif|sticker&page= or /api/gifs/trending; the server asks Klipy, keeps answers for ten minutes and
 * hands back plain results. The pictures themselves come from Klipy's CDN. Klipy wants its search box to read "Search KLIPY".
 * Without a key it falls back to the stack's own SearXNG (setting `searxUrl`, compose sets it), which needs no key at all.
 */

export interface GifItem {
  id: string;
  title: string;
  /** Small animated preview for the grid. */
  preview: { url: string; width: number; height: number };
  /** What to send. */
  full: { url: string; width: number; height: number; mime: string };
}

export interface GifPage {
  items: GifItem[];
  page: number;
  hasNext: boolean;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined);
const num = (v: unknown) => (typeof v === 'number' ? v : Number(v) || 0);

function pick(files: Json | undefined, sizes: string[], formats: string[]) {
  for (const size of sizes) {
    const s = obj(files?.[size]);
    for (const format of formats) {
      const f = obj(s?.[format]);
      const url = typeof f?.url === 'string' ? f.url : undefined;
      if (url && url.startsWith('https://')) return { url, width: num(f!.width), height: num(f!.height), format };
    }
  }
  return null;
}

const MIME: Record<string, string> = { webp: 'image/webp', gif: 'image/gif', png: 'image/png' };

/** Klipy's answer ({ data: { data: [...], current_page, has_next } }) as plain results. Items without a usable picture are dropped. */
export function parseKlipy(body: unknown, kind: 'gif' | 'sticker'): GifPage {
  const outer = obj(obj(body)?.data);
  const list = Array.isArray(outer?.data) ? (outer!.data as unknown[]) : [];
  const items: GifItem[] = [];
  for (const raw of list) {
    const it = obj(raw);
    if (!it) continue;
    const files = obj(it.file) ?? obj(it.files);
    // Stickers keep their transparency as WebP; GIFs go as GIF so every app can play them.
    const full = pick(files, ['md', 'hd', 'sm'], kind === 'sticker' ? ['webp', 'png', 'gif'] : ['gif', 'webp']);
    const preview = pick(files, ['sm', 'xs', 'md'], ['webp', 'gif']);
    if (!full || !preview) continue;
    items.push({
      id: String(it.slug ?? it.id ?? full.url),
      title: typeof it.title === 'string' ? it.title.slice(0, 200) : '',
      preview: { url: preview.url, width: preview.width, height: preview.height },
      full: { url: full.url, width: full.width, height: full.height, mime: MIME[full.format] ?? 'image/gif' },
    });
  }
  return { items, page: num(outer?.current_page) || 1, hasNext: outer?.has_next === true };
}

/** A SearXNG answer (format=json, categories=images) as plain results: only https pictures that move (GIF or WebP), or for stickers also PNG. */
export function parseSearx(body: unknown, kind: 'gif' | 'sticker', page: number): GifPage {
  const list = Array.isArray(obj(body)?.results) ? (obj(body)!.results as unknown[]) : [];
  const items: GifItem[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (items.length >= 48) break;
    const it = obj(raw);
    const url = typeof it?.img_src === 'string' ? it.img_src : '';
    if (!url.startsWith('https://') || url.length > 2000 || seen.has(url)) continue;
    const path = (url.split(/[?#]/)[0] ?? '').toLowerCase();
    const fmt = String(it!.img_format ?? '').toLowerCase();
    const format = path.endsWith('.gif') || fmt === 'gif' ? 'gif' : path.endsWith('.webp') || fmt === 'webp' ? 'webp' : path.endsWith('.png') || fmt === 'png' ? 'png' : '';
    if (!format || (format === 'png' && kind !== 'sticker')) continue;
    const size = /(\d+)\s*[x×]\s*(\d+)/.exec(String(it!.resolution ?? ''));
    const width = size ? Number(size[1]) : 0;
    const height = size ? Number(size[2]) : 0;
    seen.add(url);
    const pic = { url, width, height };
    items.push({ id: createHash('sha1').update(url).digest('hex').slice(0, 16), title: typeof it!.title === 'string' ? it!.title.slice(0, 200) : '', preview: pic, full: { ...pic, mime: MIME[format] ?? 'image/gif' } });
  }
  return { items, page, hasNext: list.length > 0 };
}

export interface GifDeps {
  requireUser: (req: FastifyRequest, reply: FastifyReply) => { id: string } | null;
  key: () => string;
  /** Address of the stack's own SearXNG (no key needed), used when there is no Klipy key. Empty: none. */
  searx?: () => string;
  fetch?: typeof fetch;
  clock?: () => number;
  /** Makes small previews of pictures found on the open web. Left out: apps load the originals. */
  previews?: GifPreviews;
}

export function registerGifs(app: FastifyInstance, deps: GifDeps): void {
  const doFetch = deps.fetch ?? fetch;
  const clock = deps.clock ?? Date.now;
  const cache = new Map<string, { at: number; page: GifPage }>();
  const limit = new UploadLimiter(90, 60_000, clock);
  const TTL = 10 * 60_000;

  /** Web results with this server's small previews in place of the originals. Apps only take https pictures, so plain http keeps them. */
  function withPreviews(req: FastifyRequest, page: GifPage): GifPage {
    if (!deps.previews || req.protocol !== 'https' || !req.host) return page;
    const previews = deps.previews;
    return { ...page, items: page.items.map((i) => ({ ...i, preview: { ...i.preview, url: `https://${req.host}${previews.pathFor(i.preview.url)}` } })) };
  }

  async function ask(req: FastifyRequest, reply: FastifyReply, mode: 'search' | 'trending') {
    const me = deps.requireUser(req, reply);
    if (!me) return;
    const key = deps.key().trim();
    const searx = (deps.searx?.() ?? '').trim().replace(/\/+$/, '');
    if (!key && !searx) return reply.code(503).send({ error: 'GIF search is off on this server' });
    if (!limit.allow(me.id)) return reply.code(429).header('retry-after', '60').send({ error: 'slow down' });
    const query = req.query as { q?: string; kind?: string; page?: string; locale?: string };
    const kind = query.kind === 'sticker' ? 'sticker' : 'gif';
    const q = String(query.q ?? '').trim().slice(0, 100);
    if (mode === 'search' && !q) return { items: [], page: 1, hasNext: false };
    const page = Math.min(Math.max(Number(query.page) || 1, 1), 50);
    const locale = /^[a-z]{2}$/i.test(query.locale ?? '') ? query.locale!.toLowerCase() : '';
    const cacheKey = `${mode}|${kind}|${q.toLowerCase()}|${page}|${locale}`;
    const hit = cache.get(cacheKey);
    if (hit && clock() - hit.at < TTL) return key ? hit.page : withPreviews(req, hit.page);

    if (!key) {
      // No Klipy key: ask the stack's SearXNG for pictures from the open web.
      const words = mode === 'search' ? q : 'funny reaction';
      const params = new URLSearchParams({ q: `${words} ${kind === 'sticker' ? 'sticker' : 'gif'}`, categories: 'images', format: 'json', pageno: String(page), safesearch: '1' });
      if (locale) params.set('language', locale);
      let body: unknown;
      try {
        const res = await doFetch(`${searx}/search?${params}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
        if (!res.ok) {
          req.log.warn({ status: res.status }, 'searxng answered with an error');
          return reply.code(502).send({ error: 'GIF search is not answering' });
        }
        body = await res.json();
      } catch {
        return reply.code(502).send({ error: 'GIF search is not answering' });
      }
      const result = parseSearx(body, kind, page);
      cache.set(cacheKey, { at: clock(), page: result });
      if (cache.size > 500) cache.delete(cache.keys().next().value as string);
      const answer = withPreviews(req, result);
      // The first screenful is started on now, before the app asks for it.
      if (answer !== result) deps.previews?.warm(result.items.slice(0, 12).map((i) => i.preview.url));
      return answer;
    }

    // Klipy asks for a steady id per person; it never learns who they are.
    const customer = createHash('sha256').update(`hearth-gifs:${key}:${me.id}`).digest('hex').slice(0, 32);
    const params = new URLSearchParams({ page: String(page), per_page: '30', customer_id: customer, content_filter: 'medium' });
    if (mode === 'search') params.set('q', q);
    if (locale) params.set('locale', locale);
    const url = `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/${kind === 'sticker' ? 'stickers' : 'gifs'}/${mode}?${params}`;
    let body: unknown;
    try {
      const res = await doFetch(url, { headers: { accept: 'application/json', 'user-agent': 'Hearth server' }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        req.log.warn({ status: res.status }, 'klipy answered with an error');
        return reply.code(502).send({ error: res.status === 401 || res.status === 403 ? 'the Klipy key was refused' : 'GIF search is not answering' });
      }
      body = await res.json();
    } catch {
      return reply.code(502).send({ error: 'GIF search is not answering' });
    }
    const result = parseKlipy(body, kind);
    cache.set(cacheKey, { at: clock(), page: result });
    if (cache.size > 500) cache.delete(cache.keys().next().value as string);
    return result;
  }

  app.get('/api/gifs/status', async (req, reply) => {
    if (!deps.requireUser(req, reply)) return;
    if (deps.key().trim()) return { enabled: true, provider: 'klipy', placeholder: 'Search KLIPY' };
    const web = (deps.searx?.() ?? '').trim().length > 0;
    return { enabled: web, provider: web ? 'web' : 'none', placeholder: 'Search GIFs' };
  });
  app.get('/api/gifs/preview/:sig', async (req, reply) => {
    const url = String((req.query as { u?: string }).u ?? '');
    const sig = (req.params as { sig: string }).sig.replace(/\.webp$/, '');
    if (!deps.previews || !url || !deps.previews.valid(url, sig)) return reply.code(404).send({ error: 'no such preview' });
    const bytes = await deps.previews.get(url);
    if (!bytes) return reply.code(404).header('cache-control', 'public, max-age=600').send({ error: 'no such preview' });
    return reply.header('cache-control', 'public, max-age=604800, immutable').header('x-content-type-options', 'nosniff').type('image/webp').send(bytes);
  });
  app.get('/api/gifs/search', (req, reply) => ask(req, reply, 'search'));
  app.get('/api/gifs/trending', (req, reply) => ask(req, reply, 'trending'));
}
