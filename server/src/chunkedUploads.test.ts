import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerChunkedUploads, type FinishedUpload } from './chunkedUploads.js';

let app: FastifyInstance;
let tmp: string;
let posted: Array<FinishedUpload & { bytes: Buffer }>;
let max: number;
let free: number;
let allowed: boolean;
let sweep: () => void;

const as = (who: string) => ({ 'x-user': who });
const start = (size: number, more: object = {}, who = 'ann') =>
  app.inject({ method: 'POST', url: '/api/rooms/r1/uploads', headers: as(who), payload: { filename: 'big film.mkv', mime: 'video/x-matroska', size, ...more } });
const put = (id: string, offset: number, bytes: Buffer, who = 'ann') =>
  app.inject({ method: 'PUT', url: `/api/uploads/${id}?offset=${offset}`, headers: { ...as(who), 'content-type': 'application/octet-stream' }, payload: bytes });
const finish = (id: string, who = 'ann') => app.inject({ method: 'POST', url: `/api/uploads/${id}/finish`, headers: as(who) });

function build(): void {
  app = Fastify({ bodyLimit: 1024 });
  // As in the real server, where the backups have one.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  ({ sweep } = registerChunkedUploads(app, {
    dir: path.join(tmp, 'partial'),
    maxBytes: () => max,
    freeBytes: () => free,
    requireUser: (req, reply) => {
      const id = req.headers['x-user'] as string | undefined;
      if (!id) reply.code(401).send({ error: 'unauthorized' });
      return id ? { id } : null;
    },
    refusal: () => (allowed ? null : 'not a member'),
    post: (file, u) => {
      posted.push({ ...u, bytes: fs.readFileSync(file) });
      fs.rmSync(file);
      return { id: `m${posted.length}` };
    },
    messageFor: (id) => ({ id }),
  }));
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-chunks-'));
  posted = [];
  max = 1024 * 1024;
  free = 100 * 1024 ** 3;
  allowed = true;
  build();
});
afterEach(async () => {
  await app.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const file = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) % 256));

describe('files sent in pieces', () => {
  it('puts the pieces together and posts one message', async () => {
    const opened = (await start(file.length, { body: 'look', clientId: 'c1' })).json();
    expect(opened.received).toBe(0);
    expect(opened.chunk).toBeGreaterThan(1024 * 1024);
    // Pieces may be bigger than the limit on ordinary bodies.
    expect((await put(opened.id, 0, file.subarray(0, 3000))).json()).toEqual({ received: 3000 });
    expect((await put(opened.id, 3000, file.subarray(3000))).json()).toEqual({ received: 5000 });
    expect((await finish(opened.id)).json()).toEqual({ message: { id: 'm1' } });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.bytes.equals(file)).toBe(true);
    expect(posted[0]).toMatchObject({ filename: 'big film.mkv', mime: 'video/x-matroska', body: 'look', userId: 'ann', roomId: 'r1', extra: { clientId: 'c1' } });
  });

  it('gives the same message when the last answer was lost', async () => {
    const { id } = (await start(3)).json();
    await put(id, 0, Buffer.from('abc'));
    await finish(id);
    expect((await finish(id)).json()).toEqual({ message: { id: 'm1' } });
    expect((await put(id, 0, Buffer.from('abc'))).json()).toEqual({ received: 3 });
    expect(posted).toHaveLength(1);
  });

  it('says where it is when a piece comes twice or too early', async () => {
    const { id } = (await start(6)).json();
    await put(id, 0, Buffer.from('abc'));
    for (const at of [0, 5]) {
      const r = await put(id, at, Buffer.from('abc'));
      expect(r.statusCode).toBe(409);
      expect(r.json().received).toBe(3);
    }
    expect((await finish(id)).statusCode).toBe(409);
    expect((await app.inject({ url: `/api/uploads/${id}`, headers: as('ann') })).json()).toEqual({ received: 3, size: 6 });
  });

  it('goes on after a restart', async () => {
    const { id } = (await start(6)).json();
    await put(id, 0, Buffer.from('abc'));
    await app.close();
    build();
    expect((await put(id, 3, Buffer.from('def'))).json()).toEqual({ received: 6 });
    await finish(id);
    expect(posted[0]!.bytes.toString()).toBe('abcdef');
  });

  it('forgets half a piece when the connection drops', async () => {
    const { id } = (await start(200_000)).json();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    await new Promise<void>((resolve) => {
      const r = http.request({ port, method: 'PUT', path: `/api/uploads/${id}?offset=0`, headers: { ...as('ann'), 'content-type': 'application/octet-stream', 'content-length': 100_000 } });
      r.on('error', () => resolve());
      r.write(Buffer.alloc(70_000, 1), () => setTimeout(() => r.destroy(new Error('gone')), 50));
    });
    await expect.poll(async () => (await put(id, 0, Buffer.alloc(100_000, 2))).statusCode).toBe(200);
    await put(id, 100_000, Buffer.alloc(100_000, 3));
    await finish(id);
    expect(posted[0]!.bytes[0]).toBe(2);
    expect(posted[0]!.bytes.length).toBe(200_000);
  });

  it('refuses more bytes than the file has', async () => {
    const { id } = (await start(3)).json();
    expect((await put(id, 0, Buffer.from('abcd'))).statusCode).toBe(413);
    expect((await put(id, 0, Buffer.from('abc'))).statusCode).toBe(200);
  });

  it('refuses files that are too big, or that the disk has no room for', async () => {
    expect((await start(max + 1)).json()).toMatchObject({ error: 'files can be up to 1 MB' });
    max = 2 * 1024 ** 3;
    expect((await start(max + 1)).json()).toMatchObject({ error: 'files can be up to 2 GB' });
    expect((await start(300 * 1024 ** 2, { encrypted: true })).json()).toMatchObject({ error: 'files in an encrypted chat can be up to 200 MB' });
    expect((await start(-1)).statusCode).toBe(400);
    free = 2 * 1024 ** 3 + 1000;
    expect((await start(900)).statusCode).toBe(200);
    // The first one has not arrived yet, but its room is taken.
    expect((await start(900)).statusCode).toBe(507);
  });

  it('is only open to the person who began it, in a chat they may write in', async () => {
    const { id } = (await start(3)).json();
    expect((await put(id, 0, Buffer.from('abc'), 'bob')).statusCode).toBe(404);
    expect((await finish(id, 'bob')).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/uploads/..%2f..%2fx', headers: as('ann') })).statusCode).toBe(404);
    await put(id, 0, Buffer.from('abc'));
    allowed = false;
    expect((await finish(id)).statusCode).toBe(403);
    expect((await start(3)).statusCode).toBe(403);
    expect(posted).toHaveLength(0);
  });

  it('throws unfinished files away after a day, and cancelled ones at once', async () => {
    const { id } = (await start(3)).json();
    const other = (await start(3)).json().id;
    const dir = path.join(tmp, 'partial');
    const info = path.join(dir, `${id}.json`);
    fs.writeFileSync(info, JSON.stringify({ ...JSON.parse(fs.readFileSync(info, 'utf8')), touched: Date.now() - 25 * 3600_000 }));
    sweep();
    expect(fs.readdirSync(dir).sort()).toEqual([`${other}.json`, `${other}.part`].sort());
    await app.inject({ method: 'DELETE', url: `/api/uploads/${other}`, headers: as('ann') });
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});
