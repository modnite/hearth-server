import { db, memberIds } from './db.js';

/**
 * One encryption key per call, whether the chat is encrypted or not. The first device in makes it and wraps it to the
 * devices of the chat's members; this server only keeps the wraps, which it cannot open. Protocol: docs/API.md, "Calls".
 *
 * Kept in the database, so a restart in the middle of a call doesn't lose the key.
 */
export type CallMode = 'none' | 'chat' | 'call';

export interface Wrap {
  eph: string;
  n: string;
  ct: string;
}

export interface CallEncryption {
  mode: CallMode;
  keyId?: string | null;
  wrap?: Wrap | null;
}

/** An app not opened for this long doesn't keep a chat's calls on the old way. */
export const FORGET_DEVICE_MS = 14 * 24 * 60 * 60_000;
/** A key whose call never came to be (the app closed between asking for a token and joining) is dropped after this. */
export const UNUSED_MS = 30_000;
/** How long after a start the live calls may still have to be taken over from the media server. */
const SETTLE_MS = 60_000;

const bootedAt = Date.now();

export const TOO_OLD = 'This call is encrypted and needs a newer version of Hearth. Update the app to join.';

type Row = { mode: CallMode; key_id: string | null; created_at: number };

const rowOf = (roomId: string): Row | undefined =>
  db.prepare('SELECT mode, key_id, created_at FROM call_keys WHERE room_id = ?').get(roomId) as Row | undefined;

export function noteCallDevice(userId: string, device: string, callKeys: boolean, at = Date.now()): void {
  db.prepare(
    `INSERT INTO call_devices (user_id, device, call_keys, first_seen, seen_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id, device) DO UPDATE SET call_keys = excluded.call_keys, seen_at = excluded.seen_at`,
  ).run(userId, device, callKeys ? 1 : 0, at, at);
}

/** Whether every app every member of this chat has used lately knows call keys. */
export function everyoneHasCallKeys(roomId: string, at = Date.now()): boolean {
  const since = at - FORGET_DEVICE_MS;
  const first = (db.prepare('SELECT MIN(first_seen) AS t FROM call_devices').get() as { t: number | null }).t;
  // Until this server has been watching for that long, someone it hasn't seen may well come back with an old app.
  const watchedLongEnough = first !== null && first <= since;
  for (const user of memberIds(roomId)) {
    const devices = db.prepare('SELECT call_keys AS ok FROM call_devices WHERE user_id = ? AND seen_at > ?').all(user, since) as { ok: number }[];
    if (devices.some((d) => !d.ok)) return false;
    if (devices.length === 0 && !watchedLongEnough) return false;
  }
  return true;
}

function legacyMode(roomId: string): CallMode {
  const room = db.prepare('SELECT encrypted FROM rooms WHERE id = ?').get(roomId) as { encrypted: number } | undefined;
  return room?.encrypted ? 'chat' : 'none';
}

function decide(roomId: string): CallMode {
  const setting = process.env.CALL_ENCRYPTION ?? 'auto';
  if (setting === 'always') return 'call';
  if (setting === 'off') return legacyMode(roomId);
  return everyoneHasCallKeys(roomId) ? 'call' : legacyMode(roomId);
}

/** The call is over: its key goes with it. */
export function forgetCallKey(roomId: string): void {
  db.prepare('DELETE FROM call_key_wraps WHERE room_id = ?').run(roomId);
  db.prepare('DELETE FROM call_keys WHERE room_id = ?').run(roomId);
}

/** A call taken over from the media server after a restart. Without a row it began before this server knew call keys. */
export function adoptCall(roomId: string): void {
  db.prepare('INSERT OR IGNORE INTO call_keys (room_id, mode, key_id, created_at) VALUES (?, ?, NULL, ?)').run(roomId, legacyMode(roomId), Date.now());
}

/** What the hub knows about the call: whether there is one, and whether anyone is in it besides the one asking. */
export interface CallNow {
  live: boolean;
  others: boolean;
}

/** How this call is encrypted. Decided once per call, by the first who asks. */
export function callMode(roomId: string, call: CallNow, at = Date.now()): CallMode {
  const row = rowOf(roomId);
  if (row && !call.live && at - row.created_at > UNUSED_MS && at - bootedAt > SETTLE_MS) forgetCallKey(roomId);
  else if (row) return row.mode;
  const mode = decide(roomId);
  db.prepare('INSERT OR REPLACE INTO call_keys (room_id, mode, key_id, created_at) VALUES (?, ?, NULL, ?)').run(roomId, mode, at);
  return mode;
}

/** The current key of a call as this device can have it. */
export function currentKey(roomId: string, keyDevice: string, call: CallNow, at = Date.now()): { keyId: string | null; wrap: Wrap | null } {
  const row = rowOf(roomId);
  if (!row?.key_id) return { keyId: null, wrap: null };
  const wrap = db.prepare('SELECT eph, n, ct FROM call_key_wraps WHERE room_id = ? AND key_id = ? AND device = ?').get(roomId, row.key_id, keyDevice) as Wrap | undefined;
  // Nobody is left who could hand the key over: the one asking makes a new one. The time gives whoever made it a chance to join.
  if (!wrap && !call.others && at - row.created_at > UNUSED_MS && at - bootedAt > SETTLE_MS) {
    db.prepare('UPDATE call_keys SET key_id = NULL, created_at = ? WHERE room_id = ?').run(at, roomId);
    return { keyId: null, wrap: null };
  }
  return { keyId: row.key_id, wrap: wrap ?? null };
}

/** Take a new key for the call, or more wraps of the one it has. The first claim wins; the answer is always the key that counts. */
export function claimKey(roomId: string, keyId: string, wraps: (Wrap & { device: string })[], at = Date.now()): string | null {
  return db.transaction(() => {
    const row = rowOf(roomId);
    if (!row || row.mode !== 'call') return null;
    if (row.key_id === null) db.prepare('UPDATE call_keys SET key_id = ?, created_at = ? WHERE room_id = ?').run(keyId, at, roomId);
    else if (row.key_id !== keyId) return row.key_id;
    // A wrap that is there stays: nobody else in the chat can swap a good one for a bad one.
    const add = db.prepare('INSERT OR IGNORE INTO call_key_wraps (room_id, key_id, device, eph, n, ct) VALUES (?, ?, ?, ?, ?, ?)');
    for (const w of wraps) add.run(roomId, keyId, w.device, w.eph, w.n, w.ct);
    return keyId;
  })();
}

/** Every device of the chat's members that a call key can be wrapped to. */
export function callKeyDevices(roomId: string): { id: string; publicKey: string }[] {
  return db
    .prepare(
      `SELECT d.id, d.public_key AS publicKey FROM e2ee_devices d
       JOIN room_members m ON m.user_id = d.user_id WHERE m.room_id = ? ORDER BY d.created_at`,
    )
    .all(roomId) as { id: string; publicKey: string }[];
}

/**
 * Makes sure this device can be wrapped to. A device id that belongs to someone else is left alone, unless the key is the
 * same: then it is one app where another account signed in (apps keep their id and key), and nobody else can open its wraps.
 */
export function registerKeyDevice(userId: string, id: string, publicKey: string): boolean {
  const had = db.prepare('SELECT user_id AS u, public_key AS k FROM e2ee_devices WHERE id = ?').get(id) as { u: string; k: string } | undefined;
  if (had && had.u !== userId) {
    if (had.k !== publicKey) return false;
    db.prepare('UPDATE e2ee_devices SET user_id = ? WHERE id = ?').run(userId, id);
  }
  if (had?.k !== publicKey) {
    db.prepare(
      `INSERT INTO e2ee_devices (id, user_id, public_key, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET public_key = excluded.public_key`,
    ).run(id, userId, publicKey, Date.now());
    // wraps made for its old key are of no use to it
    db.prepare('DELETE FROM call_key_wraps WHERE device = ?').run(id);
  }
  return true;
}

export function keyDeviceOf(userId: string, id: string): { publicKey: string } | undefined {
  return db.prepare('SELECT public_key AS publicKey FROM e2ee_devices WHERE id = ? AND user_id = ?').get(id, userId) as { publicKey: string } | undefined;
}
