/**
 * Files sent in pieces. A proxy in front of the server (Cloudflare's free plan stops at 100 MB per request) limits one request, not
 * a file: an app opens an upload, sends the file piece by piece, and finishes it, which posts the message.
 *
 *   POST   /api/rooms/:id/uploads          { filename, mime, size, body?, encrypted?, envelope? }  ->  { id, chunk, received }
 *   PUT    /api/uploads/:id?offset=N       the bytes from N on, application/octet-stream           ->  { received }
 *   GET    /api/uploads/:id                                                                        ->  { received, size }
 *   POST   /api/uploads/:id/finish                                                                 ->  { message }
 *   DELETE /api/uploads/:id
 *
 * Every step can be repeated after a lost answer: a piece at the wrong place gets 409 with the place the server is at, and finishing
 * twice gives the same message. An upload nobody touched for a day is thrown away.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { nanoid } from 'nanoid';

/** What an app should send at once. Small enough that a dropped connection costs little. */
export const CHUNK_SIZE = 8 * 1024 * 1024;
/** The most one piece may be, whatever the app chose. */
const CHUNK_LIMIT = 32 * 1024 * 1024;
/** Room that always stays free on the disk: the database lives there too. */
const DISK_RESERVE = 2 * 1024 * 1024 * 1024;
const STALE_MS = 24 * 60 * 60 * 1000;
const OPEN_PER_PERSON = 10;
/** A file for an encrypted chat has to fit in a phone's memory to be opened there (and a little more, for the seal). */
const SEALED_LIMIT = 200 * 1024 * 1024 + 4096;

const words = (bytes: number): string => (bytes >= 1024 ** 3 ? `${+(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.floor(bytes / 1024 ** 2)} MB`);

export interface FinishedUpload {
  userId: string;
  roomId: string;
  filename: string;
  mime: string;
  size: number;
  body: string;
  encrypted: boolean;
  envelope: string;
  /** What the app put in the opening request beside the fields above. */
  extra: Record<string, unknown>;
}

interface Upload extends FinishedUpload {
  id: string;
  touched: number;
  messageId: string;
}

export interface ChunkedUploadDeps {
  /** Where unfinished files are kept: on the same disk as the finished ones. */
  dir: string;
  maxBytes: () => number;
  requireUser: (req: FastifyRequest, reply: FastifyReply) => { id: string } | null;
  /** Why this person may not post this file here, or null when they may. */
  refusal: (roomId: string, userId: string, file: { filename: string; mime: string }) => string | null;
  /** Moves the file in and posts the message. */
  post: (file: string, upload: FinishedUpload) => { id: string };
  messageFor: (messageId: string) => unknown | null;
  freeBytes?: (dir: string) => number;
}

const diskFree = (dir: string): number => {
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
};

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

export function registerChunkedUploads(app: FastifyInstance, deps: ChunkedUploadDeps): { sweep: () => void } {
  const { dir } = deps;
  const free = deps.freeBytes ?? diskFree;
  fs.mkdirSync(dir, { recursive: true });
  const busy = new Set<string>();

  const infoFile = (id: string): string => path.join(dir, `${id}.json`);
  const dataFile = (id: string): string => path.join(dir, `${id}.part`);
  const load = (id: string): Upload | null => {
    if (!/^[\w-]{10,40}$/.test(id)) return null;
    try {
      return JSON.parse(fs.readFileSync(infoFile(id), 'utf8')) as Upload;
    } catch {
      return null;
    }
  };
  const save = (u: Upload): void => {
    fs.writeFileSync(`${infoFile(u.id)}.new`, JSON.stringify(u));
    fs.renameSync(`${infoFile(u.id)}.new`, infoFile(u.id));
  };
  const drop = (id: string): void => {
    fs.rmSync(dataFile(id), { force: true });
    fs.rmSync(infoFile(id), { force: true });
  };
  const received = (id: string): number => {
    try {
      return fs.statSync(dataFile(id)).size;
    } catch {
      return 0;
    }
  };
  const all = (): Upload[] =>
    fs.readdirSync(dir).flatMap((f) => (f.endsWith('.json') ? (load(f.slice(0, -5)) ?? []) : []));

  const sweep = (): void => {
    for (const f of fs.readdirSync(dir)) {
      const id = f.split('.')[0]!;
      const u = load(id);
      if (busy.has(id)) continue;
      if (u ? Date.now() - u.touched > STALE_MS : Date.now() - (fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0) > STALE_MS) {
        fs.rmSync(path.join(dir, f), { force: true });
        if (u) drop(id);
      }
    }
  };

  /** The caller's own upload, or an answer already given. */
  const mine = (req: FastifyRequest, reply: FastifyReply): Upload | null => {
    const me = deps.requireUser(req, reply);
    if (!me) return null;
    const u = load((req.params as { id: string }).id);
    if (!u || u.userId !== me.id) {
      reply.code(404).send({ error: 'this upload is gone, send the file again' });
      return null;
    }
    return u;
  };

  // The bytes go straight to the disk, so this one kind of body is not read into memory. Only for the routes below.
  void app.register(async (scope) => {
    // The server backups bring a parser of their own for this kind; it stays as it is outside this scope.
    if (scope.hasContentTypeParser('application/octet-stream')) scope.removeContentTypeParser('application/octet-stream');
    scope.addContentTypeParser('application/octet-stream', (_req, payload, done) => done(null, payload));

    scope.post('/api/rooms/:id/uploads', async (req, reply) => {
      const me = deps.requireUser(req, reply);
      if (!me) return;
      const roomId = (req.params as { id: string }).id;
      const { filename, mime, size, body, encrypted, envelope, ...extra } = (req.body ?? {}) as Record<string, unknown>;
      const no = deps.refusal(roomId, me.id, { filename: text(filename, 400), mime: text(mime, 200) });
      if (no) return reply.code(403).send({ error: no });
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return reply.code(400).send({ error: 'the size of the file is required' });
      const max = encrypted === true ? Math.min(SEALED_LIMIT, deps.maxBytes()) : deps.maxBytes();
      if (size > max) return reply.code(413).send({ error: `${encrypted === true ? 'files in an encrypted chat' : 'files'} can be up to ${words(max)}`, max });

      sweep();
      const open = all().filter((u) => !u.messageId);
      if (open.filter((u) => u.userId === me.id).length >= OPEN_PER_PERSON) return reply.code(429).send({ error: 'too many files at once, wait for the others to finish' });
      const promised = open.reduce((sum, u) => sum + Math.max(0, u.size - received(u.id)), 0);
      if (free(dir) - promised - size < DISK_RESERVE) return reply.code(507).send({ error: 'the server has no room for this file' });

      const u: Upload = {
        id: nanoid(),
        userId: me.id,
        roomId,
        filename: text(filename, 400) || 'file',
        mime: /^[\w.+-]+\/[\w.+-]+$/.test(text(mime, 200)) ? text(mime, 200) : 'application/octet-stream',
        size,
        body: text(body, 16000),
        encrypted: encrypted === true,
        envelope: encrypted === true ? text(envelope, 2000) : '',
        extra,
        touched: Date.now(),
        messageId: '',
      };
      fs.writeFileSync(dataFile(u.id), '');
      save(u);
      return { id: u.id, chunk: CHUNK_SIZE, received: 0 };
    });

    scope.get('/api/uploads/:id', async (req, reply) => {
      const u = mine(req, reply);
      if (!u) return;
      return { received: u.messageId ? u.size : received(u.id), size: u.size };
    });

    scope.put('/api/uploads/:id', { bodyLimit: CHUNK_LIMIT }, async (req, reply) => {
      const u = mine(req, reply);
      if (!u) return;
      if (u.messageId) return { received: u.size };
      const at = received(u.id);
      const offset = Number((req.query as { offset?: string }).offset);
      // The connection behind the last try may not have noticed yet that it is dead.
      if (busy.has(u.id)) return reply.code(409).header('retry-after', '1').send({ error: 'busy', busy: true, received: at });
      if (offset !== at) return reply.code(409).send({ error: 'wrong place', received: at });
      const stream = req.body as Readable | undefined;
      if (!stream || typeof stream.pipe !== 'function') return reply.code(415).send({ error: 'send the bytes as application/octet-stream' });

      busy.add(u.id);
      try {
        const limit = Math.min(CHUNK_LIMIT, u.size - at);
        let got = 0;
        await pipeline(
          stream,
          async function* (source: AsyncIterable<Buffer>) {
            for await (const piece of source) {
              got += piece.length;
              if (got > limit) throw Object.assign(new Error('more bytes than the file has'), { statusCode: 413 });
              yield piece;
            }
          },
          fs.createWriteStream(dataFile(u.id), { flags: 'r+', start: at }),
        );
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && got !== declared) throw Object.assign(new Error('the piece did not arrive whole'), { statusCode: 409 });
        u.touched = Date.now();
        save(u);
        return { received: at + got };
      } catch (e) {
        // Half a piece is no piece: the app sends it again from where it began.
        if (fs.existsSync(dataFile(u.id))) fs.truncateSync(dataFile(u.id), at);
        const code = (e as { statusCode?: number }).statusCode;
        if (!code) req.log.warn({ err: e }, 'a piece of an upload was lost');
        return reply.code(code ?? 500).send({ error: code ? (e as Error).message : 'the piece could not be kept', received: at });
      } finally {
        busy.delete(u.id);
      }
    });

    scope.post('/api/uploads/:id/finish', async (req, reply) => {
      const u = mine(req, reply);
      if (!u) return;
      if (u.messageId) {
        const message = deps.messageFor(u.messageId);
        return message ? { message } : reply.code(404).send({ error: 'this message was deleted' });
      }
      const at = received(u.id);
      if (busy.has(u.id) || at !== u.size) return reply.code(409).send({ error: 'the file is not complete', busy: busy.has(u.id), received: at });
      const no = deps.refusal(u.roomId, u.userId, u);
      if (no) {
        drop(u.id);
        return reply.code(403).send({ error: no });
      }
      const { id } = deps.post(dataFile(u.id), u);
      u.messageId = id;
      u.touched = Date.now();
      save(u);
      return { message: deps.messageFor(id) };
    });

    scope.delete('/api/uploads/:id', async (req, reply) => {
      const u = mine(req, reply);
      if (!u) return;
      drop(u.id);
      return { ok: true };
    });
  });

  sweep();
  const hourly = setInterval(sweep, 3600_000);
  hourly.unref();
  app.addHook('onClose', async () => clearInterval(hourly));
  return { sweep };
}
