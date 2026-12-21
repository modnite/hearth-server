import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db, now } from './db.js';

/**
 * Pinned message history, per person. Closing a chat's pinned banner stores that pin here, so the banner stays closed on every
 * device and after a restart. The stored pins make a list ("Pinned history") that can be emptied one entry at a time or all at
 * once. Emptying an entry hides it from the list but keeps the banner closed: only a fresh pin of that message opens it again.
 * Pins stay room-wide as before (room_pins); nothing here changes what anyone else sees.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS pin_history (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  room_id    TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  closed_at  INTEGER NOT NULL,
  closed     INTEGER NOT NULL DEFAULT 1,
  purged     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_pin_history_room ON pin_history(user_id, room_id);
`);

/** Ids of the pins whose banner I closed in this room (purged entries included: their banner stays closed). */
export const closedPinIds = (roomId: string, userId: string): string[] =>
  (
    db
      .prepare('SELECT message_id FROM pin_history WHERE room_id = ? AND user_id = ? AND closed = 1')
      .all(roomId, userId) as { message_id: string }[]
  ).map((r) => r.message_id);

/** Close a pin's banner for me: it goes into my pinned history (back into it, if I had emptied it out before). */
export const closePin = (roomId: string, userId: string, messageId: string, at = now()): void => {
  db.prepare(
    `INSERT INTO pin_history (user_id, room_id, message_id, closed_at, closed, purged) VALUES (?, ?, ?, ?, 1, 0)
     ON CONFLICT (user_id, message_id) DO UPDATE SET closed_at = excluded.closed_at, closed = 1, purged = 0`,
  ).run(userId, roomId, messageId, at);
};

/** My pinned history for a room, most recently closed first, emptied entries left out. */
export const pinHistory = (roomId: string, userId: string): { messageId: string; closedAt: number }[] =>
  (
    db
      .prepare(
        'SELECT message_id, closed_at FROM pin_history WHERE room_id = ? AND user_id = ? AND purged = 0 ORDER BY closed_at DESC',
      )
      .all(roomId, userId) as { message_id: string; closed_at: number }[]
  ).map((r) => ({ messageId: r.message_id, closedAt: r.closed_at }));

/** Empty one entry, a whole room's history (messageId null) or every room's (roomId null too). Returns how many went. */
export const purgePins = (userId: string, roomId: string | null, messageId: string | null = null): number => {
  if (roomId && messageId)
    return db.prepare('UPDATE pin_history SET purged = 1 WHERE user_id = ? AND room_id = ? AND message_id = ? AND purged = 0')
      .run(userId, roomId, messageId).changes;
  if (roomId)
    return db.prepare('UPDATE pin_history SET purged = 1 WHERE user_id = ? AND room_id = ? AND purged = 0').run(userId, roomId).changes;
  return db.prepare('UPDATE pin_history SET purged = 1 WHERE user_id = ? AND purged = 0').run(userId).changes;
};

/** A message was pinned (again): its banner opens for everyone who had closed it. Their history entries stay. */
export const pinReopened = (messageId: string): void => {
  db.prepare('UPDATE pin_history SET closed = 0 WHERE message_id = ?').run(messageId);
  // An emptied entry that no longer keeps a banner closed has no reason to stay.
  db.prepare('DELETE FROM pin_history WHERE message_id = ? AND purged = 1').run(messageId);
};

type Deps = {
  requireUser: (req: FastifyRequest, reply: FastifyReply) => { id: string } | null | undefined;
  isMember: (roomId: string, userId: string) => boolean;
  /** The message in the shape the clients know, or null when it is gone or not in this room. */
  message: (id: string, roomId: string) => unknown | null;
  /** Tell every device of one person. */
  tell: (userId: string, frame: Record<string, unknown>) => void;
};

export function registerPinHistory(app: FastifyInstance, d: Deps): void {
  const frame = (userId: string, roomId: string | null) =>
    d.tell(userId, { t: 'pinHistory', roomId, closed: roomId ? closedPinIds(roomId, userId) : null });

  const room = (req: FastifyRequest, reply: FastifyReply) => {
    const me = d.requireUser(req, reply);
    if (!me) return null;
    const roomId = (req.params as { id: string }).id;
    if (!d.isMember(roomId, me.id)) {
      reply.code(403).send({ error: 'not a member' });
      return null;
    }
    return { me, roomId };
  };

  /** My pinned history for this chat. */
  app.get('/api/rooms/:id/pin-history', async (req, reply) => {
    const r = room(req, reply);
    if (!r) return;
    const items = pinHistory(r.roomId, r.me.id)
      .map((h) => ({ message: d.message(h.messageId, r.roomId), closedAt: h.closedAt }))
      .filter((h) => h.message);
    return { items, closed: closedPinIds(r.roomId, r.me.id) };
  });

  /** Close a pinned banner: { messageId }. */
  app.post('/api/rooms/:id/pin-history', async (req, reply) => {
    const r = room(req, reply);
    if (!r) return;
    const { messageId } = (req.body ?? {}) as { messageId?: string };
    if (typeof messageId !== 'string' || !d.message(messageId, r.roomId)) return reply.code(404).send({ error: 'no such message' });
    closePin(r.roomId, r.me.id, messageId);
    frame(r.me.id, r.roomId);
    return { closed: closedPinIds(r.roomId, r.me.id) };
  });

  /** Empty one entry of this chat's pinned history. */
  app.delete('/api/rooms/:id/pin-history/:messageId', async (req, reply) => {
    const r = room(req, reply);
    if (!r) return;
    const removed = purgePins(r.me.id, r.roomId, (req.params as { messageId: string }).messageId);
    frame(r.me.id, r.roomId);
    return { removed };
  });

  /** Empty this chat's whole pinned history. */
  app.delete('/api/rooms/:id/pin-history', async (req, reply) => {
    const r = room(req, reply);
    if (!r) return;
    const removed = purgePins(r.me.id, r.roomId);
    frame(r.me.id, r.roomId);
    return { removed };
  });

  /** Empty the pinned history of every chat. */
  app.delete('/api/pin-history', async (req, reply) => {
    const me = d.requireUser(req, reply);
    if (!me) return;
    const removed = purgePins(me.id, null);
    frame(me.id, null);
    return { removed };
  });
}
