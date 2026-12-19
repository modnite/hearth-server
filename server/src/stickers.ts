import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { nanoid } from 'nanoid';
import sharp, { type Metadata } from 'sharp';
import type Database from 'better-sqlite3';

/**
 * Sticker packs kept on this server, and each person's stickers state (installed packs and their order, favourites, recently sent),
 * so every device of an account shows the same picker. The server converts every sticker to WebP (animated stays animated) at most
 * 512 px on its longer side, and makes small thumbnails on demand for the picker grid.
 *
 * Sending a sticker into a chat makes an ordinary picture attachment named sticker-<id>.webp: every client that already shows stickers
 * shows these too. Packs are added by an administrator (admin API below, or `node dist/stickerCli.js import <folder>` in the container).
 */

export const STICKER_SIZE = 512;
const THUMB_SIZES = new Set([96, 160, 256]);
const MAX_STICKER_BYTES = 2 * 1024 * 1024;
const MAX_MINE = 300;
const MAX_RECENTS = 32;
export const PACK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SIGNAL_ID = /^[0-9a-f]{32}$/;
const SIGNAL_KEY = /^[0-9a-f]{64}$/;
const MAX_SIGNAL_PACKS = 200;
const MAX_SIGNAL_FAVOURITES = 500;

export function migrateStickers(db: Database.Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS sticker_packs (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  author     TEXT NOT NULL DEFAULT '',
  licence    TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  position   INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,  -- installed for everyone unless they remove it
  hidden     INTEGER NOT NULL DEFAULT 0,  -- not offered; stickers already sent stay viewable
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS stickers (
  id         TEXT PRIMARY KEY,
  pack_id    TEXT REFERENCES sticker_packs(id) ON DELETE CASCADE,  -- NULL for a person's own sticker
  owner_id   TEXT REFERENCES users(id) ON DELETE CASCADE,          -- set for a person's own sticker
  position   INTEGER NOT NULL DEFAULT 0,
  emoji      TEXT NOT NULL DEFAULT '',
  keywords   TEXT NOT NULL DEFAULT '',
  width      INTEGER NOT NULL,
  height     INTEGER NOT NULL,
  size       INTEGER NOT NULL,
  animated   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stickers_pack ON stickers(pack_id, position);
CREATE INDEX IF NOT EXISTS idx_stickers_owner ON stickers(owner_id, created_at);
-- One row per pack a person has touched. 'removed' keeps a default pack from coming back.
CREATE TABLE IF NOT EXISTS user_sticker_packs (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pack_id  TEXT NOT NULL REFERENCES sticker_packs(id) ON DELETE CASCADE,
  state    TEXT NOT NULL DEFAULT 'installed',
  position INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, pack_id)
);
CREATE TABLE IF NOT EXISTS user_sticker_favourites (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sticker_id TEXT NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, sticker_id)
);
CREATE TABLE IF NOT EXISTS user_sticker_recents (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sticker_id TEXT NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
  used_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, sticker_id)
);
-- Signal packs by reference: only the public pack id and key, so the apps fetch the stickers from Signal as before. Nothing of
-- them is stored here.
CREATE TABLE IF NOT EXISTS user_signal_packs (
  user_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pack_id  TEXT NOT NULL,
  pack_key TEXT NOT NULL,
  title    TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, pack_id)
);
CREATE TABLE IF NOT EXISTS user_signal_favourites (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pack_id    TEXT NOT NULL,
  pack_key   TEXT NOT NULL,
  sticker    INTEGER NOT NULL,
  emoji      TEXT NOT NULL DEFAULT '',
  added_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, pack_id, sticker)
);
CREATE TABLE IF NOT EXISTS user_sticker_rev (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  rev     INTEGER NOT NULL DEFAULT 0
);
`);
}

// ------------------------------------------------------------------ rows and views

interface PackRow {
  id: string;
  title: string;
  author: string;
  licence: string;
  source_url: string;
  position: number;
  is_default: number;
  hidden: number;
  created_at: number;
  updated_at: number;
}
export interface StickerRow {
  id: string;
  pack_id: string | null;
  owner_id: string | null;
  position: number;
  emoji: string;
  keywords: string;
  width: number;
  height: number;
  size: number;
  animated: number;
  created_at: number;
}

export function stickerView(s: StickerRow) {
  return {
    id: s.id,
    packId: s.pack_id,
    mine: s.owner_id !== null,
    emoji: s.emoji,
    keywords: s.keywords,
    width: s.width,
    height: s.height,
    animated: s.animated === 1,
    url: `/api/stickers/files/${s.id}`,
    thumb: `/api/stickers/files/${s.id}?size=160`,
  };
}

// What a picture may be before it is converted. Everything that arrives is decoded and re-encoded as WebP, so no uploaded byte is
// ever served as it came. SVG (scriptable, can point at other files) is only read from an administrator's own folder on the server.
const RASTER_FORMATS = new Set(['png', 'webp', 'gif', 'jpeg', 'heif']);
const MAX_INPUT_PIXELS = 4096 * 4096; // per frame; refuses decompression bombs before decoding
const MAX_FRAMES = 300;
const MAX_ANIMATED_PIXELS = 120_000_000; // all frames together

export class StickerRejected extends Error {}

/** Reads only the header, then refuses anything that is not a plain picture of a sane size. */
export async function checkPicture(input: Buffer, allowSvg: boolean): Promise<Metadata> {
  let meta: Metadata;
  try {
    // Only the header is read here (no pixels decoded), so no pixel limit yet: the checks below decide.
    meta = await sharp(input, { animated: true, limitInputPixels: false }).metadata();
  } catch {
    throw new StickerRejected('that is not a picture');
  }
  const format = meta.format ?? '';
  if (!(RASTER_FORMATS.has(format) || (allowSvg && format === 'svg'))) throw new StickerRejected(`pictures only (not ${format || 'this'})`);
  const width = meta.width ?? 0;
  const frameHeight = meta.pageHeight ?? meta.height ?? 0;
  const pages = meta.pages ?? 1;
  if (width < 16 || frameHeight < 16) throw new StickerRejected('too small');
  if (width * frameHeight > MAX_INPUT_PIXELS) throw new StickerRejected('too large (at most 4096 x 4096)');
  if (pages > MAX_FRAMES || width * frameHeight * pages > MAX_ANIMATED_PIXELS) throw new StickerRejected('too many frames');
  return meta;
}

/** Everything about stickers that needs the database, separate from HTTP so tests and the CLI can use it. */
export class StickerStore {
  readonly dir: string;
  constructor(
    readonly db: Database.Database,
    dataDir: string,
    readonly clock: () => number = Date.now,
  ) {
    this.dir = path.join(dataDir, 'stickers');
    fs.mkdirSync(path.join(this.dir, 'thumbs'), { recursive: true });
    migrateStickers(db);
  }

  filePath(id: string): string {
    return path.join(this.dir, `${id}.webp`);
  }

  pack(id: string): PackRow | undefined {
    return this.db.prepare('SELECT * FROM sticker_packs WHERE id = ?').get(id) as PackRow | undefined;
  }

  sticker(id: string): StickerRow | undefined {
    return this.db.prepare('SELECT * FROM stickers WHERE id = ?').get(id) as StickerRow | undefined;
  }

  stickersOf(packId: string): StickerRow[] {
    return this.db.prepare('SELECT * FROM stickers WHERE pack_id = ? ORDER BY position, created_at').all(packId) as StickerRow[];
  }

  packView(p: PackRow, withStickers: boolean, installed?: boolean) {
    const stickers = this.stickersOf(p.id);
    return {
      id: p.id,
      title: p.title,
      author: p.author,
      licence: p.licence,
      source: p.source_url,
      isDefault: p.is_default === 1,
      hidden: p.hidden === 1,
      animated: stickers.some((s) => s.animated === 1),
      count: stickers.length,
      cover: stickers[0] ? stickerView(stickers[0]) : null,
      updatedAt: p.updated_at,
      ...(installed === undefined ? {} : { installed }),
      ...(withStickers ? { stickers: stickers.map(stickerView) } : {}),
    };
  }

  allPacks(includeHidden = false): PackRow[] {
    return this.db
      .prepare(`SELECT * FROM sticker_packs ${includeHidden ? '' : 'WHERE hidden = 0'} ORDER BY position, created_at`)
      .all() as PackRow[];
  }

  // ---- a person's state

  rev(userId: string): number {
    const row = this.db.prepare('SELECT rev FROM user_sticker_rev WHERE user_id = ?').get(userId) as { rev: number } | undefined;
    return row?.rev ?? 0;
  }

  bump(userId: string): number {
    this.db
      .prepare('INSERT INTO user_sticker_rev (user_id, rev) VALUES (?, 1) ON CONFLICT(user_id) DO UPDATE SET rev = rev + 1')
      .run(userId);
    return this.rev(userId);
  }

  /** Default packs the person has never touched become installed, at the end of their list. */
  private seedDefaults(userId: string): void {
    const missing = this.db
      .prepare(
        `SELECT p.id FROM sticker_packs p
         WHERE p.is_default = 1 AND p.hidden = 0
           AND NOT EXISTS (SELECT 1 FROM user_sticker_packs u WHERE u.user_id = ? AND u.pack_id = p.id)
         ORDER BY p.position, p.created_at`,
      )
      .all(userId) as { id: string }[];
    if (!missing.length) return;
    const add = this.db.prepare(
      "INSERT OR IGNORE INTO user_sticker_packs (user_id, pack_id, state, position, added_at) VALUES (?, ?, 'installed', ?, ?)",
    );
    let pos = this.nextPosition(userId);
    for (const m of missing) add.run(userId, m.id, pos++, this.clock());
  }

  private nextPosition(userId: string): number {
    const row = this.db.prepare('SELECT MAX(position) AS p FROM user_sticker_packs WHERE user_id = ?').get(userId) as { p: number | null };
    return (row.p ?? -1) + 1;
  }

  installedIds(userId: string): string[] {
    this.seedDefaults(userId);
    return (
      this.db
        .prepare(
          `SELECT u.pack_id AS id FROM user_sticker_packs u JOIN sticker_packs p ON p.id = u.pack_id
           WHERE u.user_id = ? AND u.state = 'installed' AND p.hidden = 0 ORDER BY u.position, u.added_at`,
        )
        .all(userId) as { id: string }[]
    ).map((r) => r.id);
  }

  /** The whole picker for one person: installed packs with their stickers, favourites, recents and their own stickers. */
  me(userId: string) {
    const installed = this.installedIds(userId);
    const favourites = this.db
      .prepare(
        `SELECT s.* FROM user_sticker_favourites f JOIN stickers s ON s.id = f.sticker_id
         WHERE f.user_id = ? ORDER BY f.added_at DESC`,
      )
      .all(userId) as StickerRow[];
    const recents = this.db
      .prepare(
        `SELECT s.* FROM user_sticker_recents r JOIN stickers s ON s.id = r.sticker_id
         WHERE r.user_id = ? ORDER BY r.used_at DESC LIMIT ?`,
      )
      .all(userId, MAX_RECENTS) as StickerRow[];
    const mine = this.db.prepare('SELECT * FROM stickers WHERE owner_id = ? ORDER BY created_at DESC').all(userId) as StickerRow[];
    return {
      rev: this.rev(userId),
      packs: installed.map((id) => this.packView(this.pack(id)!, true, true)),
      favourites: favourites.map(stickerView),
      recents: recents.map(stickerView),
      mine: mine.map(stickerView),
      signalPacks: this.db
        .prepare('SELECT pack_id AS id, pack_key AS key, title FROM user_signal_packs WHERE user_id = ? ORDER BY position, added_at')
        .all(userId) as { id: string; key: string; title: string }[],
      signalFavourites: this.db
        .prepare(
          'SELECT pack_id AS packId, pack_key AS key, sticker AS stickerId, emoji FROM user_signal_favourites WHERE user_id = ? ORDER BY added_at DESC',
        )
        .all(userId) as { packId: string; key: string; stickerId: number; emoji: string }[],
    };
  }

  /** Remembers (or forgets) a Signal pack for this person by its public id and key. */
  signalPack(userId: string, id: string, key: string, title: string, on: boolean): 'ok' | 'bad' | 'full' {
    if (!SIGNAL_ID.test(id) || (on && !SIGNAL_KEY.test(key))) return 'bad';
    if (!on) {
      this.db.prepare('DELETE FROM user_signal_packs WHERE user_id = ? AND pack_id = ?').run(userId, id);
      return 'ok';
    }
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM user_signal_packs WHERE user_id = ?').get(userId) as { n: number }).n;
    const exists = this.db.prepare('SELECT 1 FROM user_signal_packs WHERE user_id = ? AND pack_id = ?').get(userId, id);
    if (!exists && n >= MAX_SIGNAL_PACKS) return 'full';
    this.db
      .prepare(
        `INSERT INTO user_signal_packs (user_id, pack_id, pack_key, title, position, added_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, pack_id) DO UPDATE SET pack_key = excluded.pack_key, title = excluded.title`,
      )
      .run(userId, id, key, title.slice(0, 80), n, this.clock());
    return 'ok';
  }

  signalFavourite(userId: string, id: string, key: string, sticker: number, emoji: string, on: boolean): 'ok' | 'bad' | 'full' {
    if (!SIGNAL_ID.test(id) || !Number.isInteger(sticker) || sticker < 0 || sticker > 1000 || (on && !SIGNAL_KEY.test(key))) return 'bad';
    if (!on) {
      this.db.prepare('DELETE FROM user_signal_favourites WHERE user_id = ? AND pack_id = ? AND sticker = ?').run(userId, id, sticker);
      return 'ok';
    }
    const n = (this.db.prepare('SELECT COUNT(*) AS n FROM user_signal_favourites WHERE user_id = ?').get(userId) as { n: number }).n;
    if (n >= MAX_SIGNAL_FAVOURITES) return 'full';
    this.db
      .prepare(
        `INSERT INTO user_signal_favourites (user_id, pack_id, pack_key, sticker, emoji, added_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, pack_id, sticker) DO UPDATE SET added_at = excluded.added_at`,
      )
      .run(userId, id, key, sticker, emoji.slice(0, 32), this.clock());
    return 'ok';
  }

  /** May this person see (and send) this sticker? Pack stickers are open to everyone signed in; own stickers to their owner. */
  canUse(userId: string, s: StickerRow): boolean {
    return s.owner_id === null || s.owner_id === userId;
  }

  install(userId: string, packId: string): boolean {
    const p = this.pack(packId);
    if (!p || p.hidden) return false;
    const existing = this.db.prepare('SELECT state FROM user_sticker_packs WHERE user_id = ? AND pack_id = ?').get(userId, packId) as
      | { state: string }
      | undefined;
    if (existing?.state === 'installed') return true;
    const pos = this.nextPosition(userId);
    this.db
      .prepare(
        `INSERT INTO user_sticker_packs (user_id, pack_id, state, position, added_at) VALUES (?, ?, 'installed', ?, ?)
         ON CONFLICT(user_id, pack_id) DO UPDATE SET state = 'installed', position = excluded.position, added_at = excluded.added_at`,
      )
      .run(userId, packId, pos, this.clock());
    return true;
  }

  uninstall(userId: string, packId: string): boolean {
    if (!this.pack(packId)) return false;
    this.db
      .prepare(
        `INSERT INTO user_sticker_packs (user_id, pack_id, state, position, added_at) VALUES (?, ?, 'removed', 0, ?)
         ON CONFLICT(user_id, pack_id) DO UPDATE SET state = 'removed'`,
      )
      .run(userId, packId, this.clock());
    return true;
  }

  /** Puts the named installed packs first, in this order; any others keep their order after them. */
  reorder(userId: string, order: string[]): void {
    const current = this.installedIds(userId);
    const wanted = order.filter((id, i) => current.includes(id) && order.indexOf(id) === i);
    const rest = current.filter((id) => !wanted.includes(id));
    const set = this.db.prepare('UPDATE user_sticker_packs SET position = ? WHERE user_id = ? AND pack_id = ?');
    this.db.transaction(() => [...wanted, ...rest].forEach((id, i) => set.run(i, userId, id)))();
  }

  favourite(userId: string, stickerId: string, on: boolean): boolean {
    const s = this.sticker(stickerId);
    if (!s || !this.canUse(userId, s)) return false;
    if (on) {
      this.db
        .prepare('INSERT OR IGNORE INTO user_sticker_favourites (user_id, sticker_id, added_at) VALUES (?, ?, ?)')
        .run(userId, stickerId, this.clock());
    } else {
      this.db.prepare('DELETE FROM user_sticker_favourites WHERE user_id = ? AND sticker_id = ?').run(userId, stickerId);
    }
    return true;
  }

  used(userId: string, stickerId: string): boolean {
    const s = this.sticker(stickerId);
    if (!s || !this.canUse(userId, s)) return false;
    this.db
      .prepare(
        `INSERT INTO user_sticker_recents (user_id, sticker_id, used_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id, sticker_id) DO UPDATE SET used_at = excluded.used_at`,
      )
      .run(userId, stickerId, this.clock());
    this.db
      .prepare(
        `DELETE FROM user_sticker_recents WHERE user_id = ? AND sticker_id NOT IN
           (SELECT sticker_id FROM user_sticker_recents WHERE user_id = ? ORDER BY used_at DESC LIMIT ?)`,
      )
      .run(userId, userId, MAX_RECENTS);
    return true;
  }

  // ---- adding stickers

  /**
   * Converts any picture sharp reads (PNG, WebP, GIF, APNG, JPEG, SVG) to a WebP of at most 512 px, keeping animation.
   * Stores it and returns the new row. Throws on a file that is not a picture.
   */
  async addSticker(
    input: Buffer,
    opts: { packId?: string | null; ownerId?: string | null; emoji?: string; keywords?: string; position?: number; allowSvg?: boolean },
  ): Promise<StickerRow> {
    const meta = await checkPicture(input, opts.allowSvg === true);
    const animated = (meta.pages ?? 1) > 1;
    const webp = await sharp(input, { animated, limitInputPixels: animated ? MAX_ANIMATED_PIXELS : MAX_INPUT_PIXELS, failOn: 'error' })
      .resize(STICKER_SIZE, STICKER_SIZE, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82, effort: 5, ...(animated ? { loop: 0 } : {}) })
      .toBuffer({ resolveWithObject: true });
    const id = nanoid(14);
    fs.writeFileSync(this.filePath(id), webp.data);
    const height = animated ? (webp.info.pageHeight ?? webp.info.height) : webp.info.height;
    const position =
      opts.position ??
      (opts.packId
        ? ((this.db.prepare('SELECT MAX(position) AS p FROM stickers WHERE pack_id = ?').get(opts.packId) as { p: number | null }).p ?? -1) + 1
        : 0);
    this.db
      .prepare(
        `INSERT INTO stickers (id, pack_id, owner_id, position, emoji, keywords, width, height, size, animated, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        opts.packId ?? null,
        opts.ownerId ?? null,
        position,
        (opts.emoji ?? '').slice(0, 32),
        (opts.keywords ?? '').slice(0, 300),
        webp.info.width,
        height,
        webp.data.length,
        animated ? 1 : 0,
        this.clock(),
      );
    if (opts.packId) this.touchPack(opts.packId);
    // The grid's thumbnail now, not on the first person's first look (an animated one takes a moment to make).
    await this.fileFor(id, 160).catch(() => undefined);
    return this.sticker(id)!;
  }

  mineCount(userId: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM stickers WHERE owner_id = ?').get(userId) as { n: number }).n;
  }

  removeSticker(id: string): void {
    const s = this.sticker(id);
    if (!s) return;
    this.db.prepare('DELETE FROM stickers WHERE id = ?').run(id);
    this.dropFiles(id);
    if (s.pack_id) this.touchPack(s.pack_id);
  }

  private dropFiles(id: string): void {
    fs.rmSync(this.filePath(id), { force: true });
    for (const size of THUMB_SIZES) fs.rmSync(this.thumbPath(id, size), { force: true });
  }

  upsertPack(p: {
    id: string;
    title: string;
    author?: string;
    licence?: string;
    source?: string;
    isDefault?: boolean;
    hidden?: boolean;
    position?: number;
  }): PackRow {
    if (!PACK_ID.test(p.id)) throw new Error('pack id: lowercase letters, digits and dashes');
    const t = this.clock();
    const old = this.pack(p.id);
    const position =
      p.position ?? old?.position ?? ((this.db.prepare('SELECT MAX(position) AS p FROM sticker_packs').get() as { p: number | null }).p ?? -1) + 1;
    this.db
      .prepare(
        `INSERT INTO sticker_packs (id, title, author, licence, source_url, position, is_default, hidden, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET title = excluded.title, author = excluded.author, licence = excluded.licence,
           source_url = excluded.source_url, position = excluded.position, is_default = excluded.is_default,
           hidden = excluded.hidden, updated_at = excluded.updated_at`,
      )
      .run(
        p.id,
        p.title.slice(0, 80),
        (p.author ?? old?.author ?? '').slice(0, 120),
        (p.licence ?? old?.licence ?? '').slice(0, 200),
        (p.source ?? old?.source_url ?? '').slice(0, 400),
        position,
        (p.isDefault ?? old?.is_default === 1) ? 1 : 0,
        (p.hidden ?? old?.hidden === 1) ? 1 : 0,
        old?.created_at ?? t,
        t,
      );
    return this.pack(p.id)!;
  }

  removePack(id: string): void {
    const ids = this.stickersOf(id).map((s) => s.id);
    this.db.prepare('DELETE FROM sticker_packs WHERE id = ?').run(id);
    for (const s of ids) this.dropFiles(s);
  }

  private touchPack(id: string): void {
    this.db.prepare('UPDATE sticker_packs SET updated_at = ? WHERE id = ?').run(this.clock(), id);
  }

  /**
   * Imports a folder: pack.json ({ id, title, author, licence, source, default, stickers: [{ file, emoji, keywords }] }) and the
   * pictures beside it. Without a stickers list every picture in the folder is taken, in name order. Importing a pack that exists
   * replaces its stickers (favourites and recents of removed stickers go with them).
   */
  async importFolder(folder: string, overrides: { isDefault?: boolean } = {}): Promise<{ id: string; added: number; skipped: string[] }> {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'pack.json'), 'utf8')) as {
      id: string;
      title: string;
      author?: string;
      licence?: string;
      source?: string;
      default?: boolean;
      stickers?: { file: string; emoji?: string; keywords?: string }[];
    };
    const list: { file: string; emoji?: string; keywords?: string }[] =
      manifest.stickers ??
      fs
        .readdirSync(folder)
        .filter((n) => /\.(webp|png|gif|apng|jpe?g|svg)$/i.test(n))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
        .map((file) => ({ file }));
    const old = this.pack(manifest.id);
    this.upsertPack({
      id: manifest.id,
      title: manifest.title,
      author: manifest.author,
      licence: manifest.licence,
      source: manifest.source,
      isDefault: overrides.isDefault ?? manifest.default ?? false,
    });
    if (old) for (const s of this.stickersOf(manifest.id)) this.removeSticker(s.id);
    let added = 0;
    const skipped: string[] = [];
    for (const [i, entry] of list.entries()) {
      const file = path.join(folder, path.basename(entry.file));
      try {
        if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 16 * 1024 * 1024) throw new StickerRejected('not a plain file of at most 16 MB');
        await this.addSticker(fs.readFileSync(file), {
          packId: manifest.id,
          allowSvg: true,
          emoji: entry.emoji,
          keywords: entry.keywords,
          position: i,
        });
        added++;
      } catch (e) {
        skipped.push(`${entry.file}: ${(e as Error).message}`);
      }
    }
    return { id: manifest.id, added, skipped };
  }

  // ---- serving

  thumbPath(id: string, size: number): string {
    return path.join(this.dir, 'thumbs', `${id}-${size}.webp`);
  }

  /** The file to send for a sticker at a size (0 = full). Thumbnails are made the first time they are asked for. */
  async fileFor(id: string, size: number): Promise<string | null> {
    const full = this.filePath(id);
    if (!fs.existsSync(full)) return null;
    if (!size || !THUMB_SIZES.has(size)) return full;
    const thumb = this.thumbPath(id, size);
    if (!fs.existsSync(thumb)) {
      const s = this.sticker(id);
      const tmp = `${thumb}.${nanoid(6)}.tmp`;
      await sharp(full, { animated: s?.animated === 1 })
        .resize(size, size, { fit: 'inside' })
        .webp({ quality: 80, effort: 4 })
        .toFile(tmp);
      fs.renameSync(tmp, thumb);
    }
    return thumb;
  }
}

// ------------------------------------------------------------------ HTTP

export interface StickerDeps {
  store: StickerStore;
  requireUser: (req: FastifyRequest, reply: FastifyReply) => { id: string; is_admin?: number } | null;
  /** Tells every connected device of this person. */
  tell: (userId: string, frame: unknown) => void;
  /** Sends a sticker into a chat as a picture attachment; returns the message to answer with, or an error. */
  sendToRoom: (
    me: { id: string },
    roomId: string,
    sticker: StickerRow,
    file: string,
    replyTo: string | undefined,
  ) => { status: number; body: unknown };
}

function sameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // apps and scripts send none; browsers always do on a cross-site POST
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

/** At most [max] uploads per person in [windowMs]: picture decoding is the costly part of this API. */
export class UploadLimiter {
  private hits = new Map<string, number[]>();
  constructor(private max: number, private windowMs: number, private clock: () => number = Date.now) {}
  allow(key: string): boolean {
    const t = this.clock();
    const recent = (this.hits.get(key) ?? []).filter((at) => t - at < this.windowMs);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    return true;
  }
}

export function registerStickers(app: FastifyInstance, deps: StickerDeps): void {
  const { store, requireUser, tell } = deps;
  const mineLimit = new UploadLimiter(30, 10 * 60_000);
  const adminLimit = new UploadLimiter(600, 10 * 60_000);
  const changed = (userId: string) => {
    const rev = store.bump(userId);
    tell(userId, { t: 'stickers.changed', rev });
    return rev;
  };
  const requireAdmin = (req: FastifyRequest, reply: FastifyReply) => {
    const me = requireUser(req, reply);
    if (!me) return null;
    if (!me.is_admin) {
      reply.code(403).send({ error: 'this needs an administrator' });
      return null;
    }
    if (req.method !== 'GET' && !sameOrigin(req)) {
      reply.code(403).send({ error: 'cross-site request refused' });
      return null;
    }
    return me;
  };
  const param = (req: FastifyRequest, name: string) => String((req.params as Record<string, string>)[name] ?? '');

  // ---- catalogue

  app.get('/api/stickers/packs', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    const installed = new Set(store.installedIds(me.id));
    return { packs: store.allPacks().map((p) => store.packView(p, false, installed.has(p.id))) };
  });

  app.get('/api/stickers/packs/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    const p = store.pack(param(req, 'id'));
    if (!p || (p.hidden && !me.is_admin)) return reply.code(404).send({ error: 'no such pack' });
    return { pack: store.packView(p, true, store.installedIds(me.id).includes(p.id)) };
  });

  app.get('/api/stickers/files/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    const id = param(req, 'id');
    const s = store.sticker(id);
    if (!s || !store.canUse(me.id, s)) return reply.code(404).send({ error: 'no such sticker' });
    const size = Number((req.query as { size?: string }).size ?? 0) || 0;
    const file = await store.fileFor(id, size);
    if (!file) return reply.code(404).send({ error: 'no such sticker' });
    reply.header('Content-Type', 'image/webp');
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    return reply.send(fs.createReadStream(file));
  });

  // ---- a person's stickers

  app.get('/api/stickers/me', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    return store.me(me.id);
  });

  app.put('/api/stickers/me/packs/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    if (!store.install(me.id, param(req, 'id'))) return reply.code(404).send({ error: 'no such pack' });
    return { rev: changed(me.id) };
  });

  app.delete('/api/stickers/me/packs/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    if (!store.uninstall(me.id, param(req, 'id'))) return reply.code(404).send({ error: 'no such pack' });
    return { rev: changed(me.id) };
  });

  app.put('/api/stickers/me/order', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    const order = (req.body as { packs?: unknown })?.packs;
    if (!Array.isArray(order) || order.some((x) => typeof x !== 'string')) return reply.code(400).send({ error: 'packs: a list of pack ids' });
    store.reorder(me.id, order as string[]);
    return { rev: changed(me.id) };
  });

  app.put('/api/stickers/me/favourites/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    if (!store.favourite(me.id, param(req, 'id'), true)) return reply.code(404).send({ error: 'no such sticker' });
    return { rev: changed(me.id) };
  });

  app.delete('/api/stickers/me/favourites/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    store.favourite(me.id, param(req, 'id'), false);
    return { rev: changed(me.id) };
  });

  /** For a sticker a client sent itself (an encrypted chat): keeps Recent in step on every device. */
  app.post('/api/stickers/me/recents/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    if (!store.used(me.id, param(req, 'id'))) return reply.code(404).send({ error: 'no such sticker' });
    return { rev: changed(me.id) };
  });

  /** A person's own sticker: a picture they made or one they kept from a chat. It is favourited straight away. */
  app.post('/api/stickers/me/mine', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    if (store.mineCount(me.id) >= MAX_MINE) return reply.code(409).send({ error: `at most ${MAX_MINE} of your own stickers` });
    if (!mineLimit.allow(me.id)) return reply.code(429).header('retry-after', '600').send({ error: 'too many stickers at once; try again later' });
    const data = await req.file({ limits: { fileSize: MAX_STICKER_BYTES } });
    if (!data) return reply.code(400).send({ error: 'no file' });
    const buf = await data.toBuffer().catch(() => null);
    if (!buf || data.file.truncated) return reply.code(413).send({ error: 'a sticker is at most 2 MB' });
    const emoji = String((data.fields as Record<string, { value?: unknown }>)?.emoji?.value ?? '');
    let s: StickerRow;
    try {
      s = await store.addSticker(buf, { ownerId: me.id, emoji });
    } catch (e) {
      return reply.code(415).send({ error: e instanceof StickerRejected ? e.message : 'that is not a picture' });
    }
    store.favourite(me.id, s.id, true);
    return { sticker: stickerView(s), rev: changed(me.id) };
  });

  app.delete('/api/stickers/me/mine/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    const s = store.sticker(param(req, 'id'));
    if (!s || s.owner_id !== me.id) return reply.code(404).send({ error: 'no such sticker' });
    store.removeSticker(s.id);
    return { rev: changed(me.id) };
  });

  // ---- Signal packs, by reference only

  const signalAnswer = (reply: FastifyReply, userId: string, r: 'ok' | 'bad' | 'full') =>
    r === 'ok' ? { rev: changed(userId) } : reply.code(r === 'bad' ? 400 : 409).send({ error: r === 'bad' ? 'not a Signal pack id and key' : 'that is the most there can be' });

  app.put('/api/stickers/me/signal/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    const b = (req.body ?? {}) as { key?: unknown; title?: unknown };
    return signalAnswer(reply, me.id, store.signalPack(me.id, param(req, 'id'), String(b.key ?? ''), String(b.title ?? ''), true));
  });

  app.delete('/api/stickers/me/signal/:id', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    return signalAnswer(reply, me.id, store.signalPack(me.id, param(req, 'id'), '', '', false));
  });

  app.put('/api/stickers/me/signal/:id/favourites/:sticker', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    const b = (req.body ?? {}) as { key?: unknown; emoji?: unknown };
    return signalAnswer(reply, me.id, store.signalFavourite(me.id, param(req, 'id'), String(b.key ?? ''), Number(param(req, 'sticker')), String(b.emoji ?? ''), true));
  });

  app.delete('/api/stickers/me/signal/:id/favourites/:sticker', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    return signalAnswer(reply, me.id, store.signalFavourite(me.id, param(req, 'id'), '', Number(param(req, 'sticker')), '', false));
  });

  // ---- sending

  app.post('/api/rooms/:id/stickers', async (req, reply) => {
    const me = requireUser(req, reply);
    if (!me) return;
    const { stickerId, replyTo } = (req.body ?? {}) as { stickerId?: string; replyTo?: string };
    const s = stickerId ? store.sticker(stickerId) : undefined;
    if (!s || !store.canUse(me.id, s)) return reply.code(404).send({ error: 'no such sticker' });
    const result = deps.sendToRoom(me, param(req, 'id'), s, store.filePath(s.id), replyTo);
    if (result.status === 200) {
      store.used(me.id, s.id);
      changed(me.id);
    }
    return reply.code(result.status).send(result.body);
  });

  // ---- administration

  app.get('/api/admin/stickers/packs', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return { packs: store.allPacks(true).map((p) => store.packView(p, false)) };
  });

  app.post('/api/admin/stickers/packs', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.id !== 'string' || typeof b.title !== 'string' || !b.title.trim())
      return reply.code(400).send({ error: 'id and title are needed' });
    try {
      const p = store.upsertPack({
        id: b.id,
        title: b.title.trim(),
        author: typeof b.author === 'string' ? b.author : undefined,
        licence: typeof b.licence === 'string' ? b.licence : undefined,
        source: typeof b.source === 'string' ? b.source : undefined,
        isDefault: typeof b.isDefault === 'boolean' ? b.isDefault : undefined,
        hidden: typeof b.hidden === 'boolean' ? b.hidden : undefined,
        position: typeof b.position === 'number' ? b.position : undefined,
      });
      return { pack: store.packView(p, true) };
    } catch (e) {
      return reply.code(400).send({ error: (e as Error).message });
    }
  });

  app.post('/api/admin/stickers/packs/:id/stickers', async (req, reply) => {
    const admin = requireAdmin(req, reply);
    if (!admin) return;
    const packId = param(req, 'id');
    if (!store.pack(packId)) return reply.code(404).send({ error: 'no such pack' });
    if (!adminLimit.allow(admin.id)) return reply.code(429).send({ error: 'slow down' });
    const data = await req.file({ limits: { fileSize: 8 * 1024 * 1024 } });
    if (!data) return reply.code(400).send({ error: 'no file' });
    const buf = await data.toBuffer().catch(() => null);
    if (!buf || data.file.truncated) return reply.code(413).send({ error: 'at most 8 MB' });
    const fields = data.fields as Record<string, { value?: unknown }>;
    try {
      const s = await store.addSticker(buf, {
        packId,
        emoji: String(fields?.emoji?.value ?? ''),
        keywords: String(fields?.keywords?.value ?? ''),
      });
      return { sticker: stickerView(s) };
    } catch (e) {
      return reply.code(415).send({ error: e instanceof StickerRejected ? e.message : 'that is not a picture' });
    }
  });

  app.delete('/api/admin/stickers/packs/:id/stickers/:sid', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const s = store.sticker(param(req, 'sid'));
    if (!s || s.pack_id !== param(req, 'id')) return reply.code(404).send({ error: 'no such sticker' });
    store.removeSticker(s.id);
    return { ok: true };
  });

  app.delete('/api/admin/stickers/packs/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!store.pack(param(req, 'id'))) return reply.code(404).send({ error: 'no such pack' });
    store.removePack(param(req, 'id'));
    return { ok: true };
  });
}
