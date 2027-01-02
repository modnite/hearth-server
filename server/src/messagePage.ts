import { db, type MessageRow } from './db.js';

export type PageAt = { before?: number; after?: number; around?: number };

/**
 * One page of a chat, oldest first, and whether there is more on either side of it. Nothing from before `cleared`
 * (when this person deleted the chat) is in it or counted.
 */
export function readPage(roomId: string, cleared: number, at: PageAt, limit: number): { rows: MessageRow[]; older: boolean; newer: boolean } {
  const take = Math.min(Math.max(1, Math.floor(limit)), 200);
  // One more than asked for tells whether there is more.
  const back = (until: number | undefined, n: number, inclusive = false): MessageRow[] =>
    db
      .prepare(`SELECT * FROM messages WHERE room_id = ? AND created_at > ? AND created_at ${inclusive ? '<=' : '<'} ? ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(roomId, cleared, until ?? Number.MAX_SAFE_INTEGER, n + 1) as MessageRow[];
  const on = (from: number, n: number): MessageRow[] =>
    db
      .prepare('SELECT * FROM messages WHERE room_id = ? AND created_at > ? AND created_at > ? ORDER BY created_at, id LIMIT ?')
      .all(roomId, cleared, from, n + 1) as MessageRow[];

  if (at.around !== undefined) {
    const half = Math.ceil(take / 2);
    const older = back(at.around, half, true);
    const newer = on(at.around, half);
    return { rows: [...older.slice(0, half).reverse(), ...newer.slice(0, half)], older: older.length > half, newer: newer.length > half };
  }
  if (at.after !== undefined) {
    const rows = on(at.after, take);
    return { rows: rows.slice(0, take), older: back(rows[0]?.created_at, 0).length > 0, newer: rows.length > take };
  }
  const rows = back(at.before, take);
  const newest = rows[0]?.created_at;
  return { rows: rows.slice(0, take).reverse(), older: rows.length > take, newer: at.before !== undefined && newest !== undefined && on(newest, 0).length > 0 };
}
