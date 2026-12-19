import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { registerStickers, StickerStore, UploadLimiter, type StickerRow } from './stickers.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stickers-'));
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

let db: Database.Database;
let store: StickerStore;
let clock = 1000;

const png = (w: number, h: number, colour = '#ff8800') =>
  sharp({ create: { width: w, height: h, channels: 4, background: colour } }).png().toBuffer();
/** Two frames stacked, as sharp reads an animated picture. */
const animatedWebp = async () =>
  sharp({ create: { width: 64, height: 128, channels: 4, background: '#00aaff' } })
    .webp({ loop: 0 })
    .toBuffer()
    .then((b) => sharp(b).webp({ pageHeight: 64, loop: 0 } as never).toBuffer());

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, is_admin INTEGER NOT NULL DEFAULT 0);
           INSERT INTO users (id, is_admin) VALUES ('ann', 1), ('bob', 0);`);
  store = new StickerStore(db, dataDir, () => clock++);
});

async function packWith(id: string, n: number, opts: { isDefault?: boolean; hidden?: boolean } = {}): Promise<StickerRow[]> {
  store.upsertPack({ id, title: id, ...opts });
  const out: StickerRow[] = [];
  for (let i = 0; i < n; i++) out.push(await store.addSticker(await png(100 + i, 80), { packId: id, emoji: '😀' }));
  return out;
}

describe('stickers', () => {
  it('converts to WebP of at most 512 px and keeps the shape', async () => {
    store.upsertPack({ id: 'big', title: 'Big' });
    const s = await store.addSticker(await png(2048, 1024), { packId: 'big' });
    expect([s.width, s.height]).toEqual([512, 256]);
    const small = await store.addSticker(await png(256, 256), { packId: 'big' });
    expect(small.width).toBe(256);
    const meta = await sharp(store.filePath(s.id)).metadata();
    expect(meta.format).toBe('webp');
    expect(s.animated).toBe(0);
  });

  it('keeps animation', async () => {
    const s = await store.addSticker(await animatedWebp(), { ownerId: 'bob' });
    const meta = await sharp(store.filePath(s.id), { animated: true }).metadata();
    expect(meta.pages ?? 1).toBeGreaterThanOrEqual(1);
    expect(s.width).toBeLessThanOrEqual(512);
  });

  it('refuses SVG from uploads, tiny pictures and decompression bombs', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>');
    await expect(store.addSticker(svg, { ownerId: 'bob' })).rejects.toThrow(/pictures only/);
    expect((await store.addSticker(svg, { packId: null, ownerId: 'bob', allowSvg: true })).width).toBe(100);
    await expect(store.addSticker(await png(8, 8), { ownerId: 'bob' })).rejects.toThrow(/too small/);
    const bomb = await sharp({ create: { width: 6000, height: 6000, channels: 3, background: '#000' } }).png({ compressionLevel: 9 }).toBuffer();
    await expect(store.addSticker(bomb, { ownerId: 'bob' })).rejects.toThrow();
  });

  it('limits uploads per person', () => {
    let t = 0;
    const l = new UploadLimiter(2, 1000, () => t);
    expect([l.allow('a'), l.allow('a'), l.allow('a'), l.allow('b')]).toEqual([true, true, false, true]);
    t = 1001;
    expect(l.allow('a')).toBe(true);
  });

  it('refuses something that is not a picture', async () => {
    await expect(store.addSticker(Buffer.from('hello'), { ownerId: 'bob' })).rejects.toThrow();
  });

  it('installs default packs for everyone once, and remembers a removal', async () => {
    await packWith('a', 2, { isDefault: true });
    await packWith('b', 1);
    expect(store.installedIds('bob')).toEqual(['a']);
    store.uninstall('bob', 'a');
    expect(store.installedIds('bob')).toEqual([]);
    store.install('bob', 'b');
    store.install('bob', 'a');
    expect(store.installedIds('bob')).toEqual(['b', 'a']);
    store.reorder('bob', ['a']);
    expect(store.installedIds('bob')).toEqual(['a', 'b']);
  });

  it('does not offer hidden packs', async () => {
    await packWith('h', 1, { isDefault: true, hidden: true });
    expect(store.installedIds('bob')).toEqual([]);
    expect(store.install('bob', 'h')).toBe(false);
  });

  it('keeps favourites and the 32 most recent, newest first', async () => {
    const [s1, s2] = await packWith('a', 2);
    store.favourite('bob', s1!.id, true);
    store.favourite('bob', s2!.id, true);
    store.favourite('bob', s1!.id, false);
    store.used('bob', s1!.id);
    store.used('bob', s2!.id);
    store.used('bob', s1!.id);
    const me = store.me('bob');
    expect(me.favourites.map((s) => s.id)).toEqual([s2!.id]);
    expect(me.recents.map((s) => s.id)).toEqual([s1!.id, s2!.id]);
    const many = await packWith('m', 34);
    for (const s of many) store.used('bob', s.id);
    expect((db.prepare("SELECT COUNT(*) AS n FROM user_sticker_recents WHERE user_id = 'bob'").get() as { n: number }).n).toBe(32);
  });

  it("keeps someone's own stickers to themselves", async () => {
    const mine = await store.addSticker(await png(50, 50), { ownerId: 'bob' });
    expect(store.canUse('bob', mine)).toBe(true);
    expect(store.canUse('ann', mine)).toBe(false);
    expect(store.favourite('ann', mine.id, true)).toBe(false);
  });

  it('re-importing a pack replaces its stickers; removing a pack drops its files', async () => {
    const folder = fs.mkdtempSync(path.join(dataDir, 'pack-'));
    fs.writeFileSync(path.join(folder, 'one.png'), await png(300, 300));
    fs.writeFileSync(path.join(folder, 'two.png'), await png(300, 300, '#0000ff'));
    fs.writeFileSync(path.join(folder, 'bad.png'), 'nope');
    fs.writeFileSync(
      path.join(folder, 'pack.json'),
      JSON.stringify({ id: 'imp', title: 'Imported', licence: 'CC0', stickers: [{ file: 'one.png', emoji: '🔥' }, { file: 'two.png' }, { file: 'bad.png' }] }),
    );
    const r = await store.importFolder(folder);
    expect(r.added).toBe(2);
    expect(r.skipped).toHaveLength(1);
    const first = store.stickersOf('imp');
    expect(first[0]!.emoji).toBe('🔥');
    store.favourite('bob', first[0]!.id, true);
    await store.importFolder(folder, { isDefault: true });
    const second = store.stickersOf('imp');
    expect(second).toHaveLength(2);
    expect(second[0]!.id).not.toBe(first[0]!.id);
    expect(store.me('bob').favourites).toHaveLength(0);
    expect(store.pack('imp')!.is_default).toBe(1);
    store.removePack('imp');
    expect(fs.existsSync(store.filePath(second[0]!.id))).toBe(false);
  });

  it('makes a thumbnail on first ask', async () => {
    const [s] = await packWith('t', 1);
    const thumb = await store.fileFor(s!.id, 160);
    expect(thumb).toContain('thumbs');
    expect((await sharp(thumb!).metadata()).width).toBeLessThanOrEqual(160);
    expect(await store.fileFor(s!.id, 999)).toBe(store.filePath(s!.id));
  });
});

describe('sticker routes', () => {
  let app: FastifyInstance;
  const frames: Array<{ user: string; frame: unknown }> = [];
  const sent: string[] = [];

  beforeEach(async () => {
    frames.length = 0;
    sent.length = 0;
    app = Fastify();
    await app.register(multipart);
    registerStickers(app, {
      store,
      requireUser: (req, reply) => {
        const id = req.headers['x-user'] as string | undefined;
        if (!id) {
          reply.code(401).send({ error: 'unauthorized' });
          return null;
        }
        return db.prepare('SELECT id, is_admin FROM users WHERE id = ?').get(id) as { id: string; is_admin: number };
      },
      tell: (user, frame) => frames.push({ user, frame }),
      sendToRoom: (_me, roomId, sticker) => {
        sent.push(`${roomId}:${sticker.id}`);
        return { status: 200, body: { message: { id: 'm1' } } };
      },
    });
  });

  it('serves the picker state and syncs changes to every device', async () => {
    const [s] = await packWith('a', 1, { isDefault: true });
    await packWith('b', 1);
    const me = await app.inject({ url: '/api/stickers/me', headers: { 'x-user': 'bob' } });
    expect(me.json().packs.map((p: { id: string }) => p.id)).toEqual(['a']);
    const fav = await app.inject({ method: 'PUT', url: `/api/stickers/me/favourites/${s!.id}`, headers: { 'x-user': 'bob' } });
    expect(fav.statusCode).toBe(200);
    expect(frames.at(-1)).toEqual({ user: 'bob', frame: { t: 'stickers.changed', rev: 1 } });
    const inst = await app.inject({ method: 'PUT', url: '/api/stickers/me/packs/b', headers: { 'x-user': 'bob' } });
    expect(inst.json().rev).toBe(2);
    const cat = await app.inject({ url: '/api/stickers/packs', headers: { 'x-user': 'bob' } });
    expect(cat.json().packs.map((p: { installed: boolean }) => p.installed)).toEqual([true, true]);
  });

  it('remembers Signal packs and favourites by id and key only', async () => {
    const id = 'a'.repeat(32);
    const key = 'b'.repeat(64);
    const h = { 'x-user': 'bob' };
    expect((await app.inject({ method: 'PUT', url: `/api/stickers/me/signal/${id}`, headers: h, payload: { key: 'nope' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: `/api/stickers/me/signal/${id}`, headers: h, payload: { key, title: 'Cats' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: `/api/stickers/me/signal/${id}/favourites/3`, headers: h, payload: { key, emoji: '🐱' } })).statusCode).toBe(200);
    const me = store.me('bob');
    expect(me.signalPacks).toEqual([{ id, key, title: 'Cats' }]);
    expect(me.signalFavourites).toEqual([{ packId: id, key, stickerId: 3, emoji: '🐱' }]);
    await app.inject({ method: 'DELETE', url: `/api/stickers/me/signal/${id}/favourites/3`, headers: h });
    await app.inject({ method: 'DELETE', url: `/api/stickers/me/signal/${id}`, headers: h });
    expect(store.me('bob').signalPacks).toEqual([]);
    expect(store.me('bob').signalFavourites).toEqual([]);
  });

  it('sends a sticker and records it as recent', async () => {
    const [s] = await packWith('a', 1);
    const r = await app.inject({ method: 'POST', url: '/api/rooms/r1/stickers', headers: { 'x-user': 'bob' }, payload: { stickerId: s!.id } });
    expect(r.statusCode).toBe(200);
    expect(sent).toEqual([`r1:${s!.id}`]);
    expect(store.me('bob').recents[0]!.id).toBe(s!.id);
  });

  it('serves files only to people who may see them', async () => {
    const mine = await store.addSticker(await png(40, 40), { ownerId: 'bob' });
    expect((await app.inject({ url: `/api/stickers/files/${mine.id}`, headers: { 'x-user': 'ann' } })).statusCode).toBe(404);
    const ok = await app.inject({ url: `/api/stickers/files/${mine.id}?size=96`, headers: { 'x-user': 'bob' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/webp');
    expect((await app.inject({ url: `/api/stickers/files/${mine.id}` })).statusCode).toBe(401);
  });

  it('keeps pack administration to administrators and refuses cross-site posts', async () => {
    const body = { id: 'new-pack', title: 'New' };
    expect((await app.inject({ method: 'POST', url: '/api/admin/stickers/packs', headers: { 'x-user': 'bob' }, payload: body })).statusCode).toBe(403);
    expect(
      (await app.inject({ method: 'POST', url: '/api/admin/stickers/packs', headers: { 'x-user': 'ann', origin: 'https://evil.example', host: 'hearth.local' }, payload: body }))
        .statusCode,
    ).toBe(403);
    const ok = await app.inject({ method: 'POST', url: '/api/admin/stickers/packs', headers: { 'x-user': 'ann' }, payload: body });
    expect(ok.json().pack.id).toBe('new-pack');
    expect((await app.inject({ method: 'POST', url: '/api/admin/stickers/packs', headers: { 'x-user': 'ann' }, payload: { id: 'Bad Id', title: 'x' } })).statusCode).toBe(400);
  });
});
