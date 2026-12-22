import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db, now } from './db.js';
import { MemberError, setOwner } from './groupMembers.js';

/**
 * How much of a chat reaches me, per person. Two separate things decide it, and Android's rules (data/Notify.kt) give the values
 * their meaning everywhere:
 *  - mutedUntil: null = not muted, -1 = muted until I turn it off, otherwise a moment in server milliseconds at which the mute ends;
 *  - notifyLevel: "all", "mentions" (only a message that names me; an encrypted one can't be read here, so it counts) or "none".
 * Only push notifications are held back: messages still arrive and the unread count still grows. Calls always ring.
 * Nobody else sees what you chose. Leaving a chat forgets it.
 */

for (const [name, type] of [['muted_until', 'INTEGER'], ['notify_level', "TEXT NOT NULL DEFAULT 'all'"]] as const) {
  if (!(db.prepare('PRAGMA table_info(room_members)').all() as { name: string }[]).some((c) => c.name === name)) {
    db.exec(`ALTER TABLE room_members ADD COLUMN ${name} ${type}`);
  }
}

export const MUTED_FOREVER = -1;
export const NOTIFY_LEVELS = ['all', 'mentions', 'none'] as const;
export type NotifyLevel = (typeof NOTIFY_LEVELS)[number];

export interface RoomNotify {
  mutedUntil: number | null;
  notifyLevel: NotifyLevel;
}

/** My settings for this chat, as the clients read them in the room. A mute that has run out reads as null. */
export function roomNotify(roomId: string, userId: string, at = now()): RoomNotify {
  const row = db.prepare('SELECT muted_until, notify_level FROM room_members WHERE room_id = ? AND user_id = ?').get(roomId, userId) as
    | { muted_until: number | null; notify_level: NotifyLevel }
    | undefined;
  const until = row?.muted_until ?? null;
  return { mutedUntil: until === MUTED_FOREVER || (until !== null && until > at) ? until : null, notifyLevel: row?.notify_level ?? 'all' };
}

export const setMuted = (roomId: string, userId: string, until: number | null): void => {
  db.prepare('UPDATE room_members SET muted_until = ? WHERE room_id = ? AND user_id = ?').run(until, roomId, userId);
};

export const setNotifyLevel = (roomId: string, userId: string, level: NotifyLevel): void => {
  db.prepare('UPDATE room_members SET notify_level = ? WHERE room_id = ? AND user_id = ?').run(level, roomId, userId);
};

/** Does this text name the person: handle or display name, whatever the case, ignoring one-letter names (as mentionsMe on Android). */
export function namesPerson(body: string, userId: string): boolean {
  const user = db.prepare('SELECT username, display_name FROM users WHERE id = ?').get(userId) as
    | { username: string; display_name: string }
    | undefined;
  const text = body.toLowerCase();
  return [user?.username, user?.display_name].some((n) => {
    const name = (n ?? '').trim().toLowerCase();
    return name.length > 1 && text.includes(name);
  });
}

/** Should this person get a push for a message in this chat? */
export function messageReaches(roomId: string, userId: string, message: { body: string; encrypted: boolean }): boolean {
  const { mutedUntil, notifyLevel } = roomNotify(roomId, userId);
  if (mutedUntil !== null || notifyLevel === 'none') return false;
  return notifyLevel === 'all' || message.encrypted || namesPerson(message.body, userId);
}

/** A nudge is aimed at the people in the chat, so "mentions" lets it through; a mute and "none" do not. */
export function nudgeReaches(roomId: string, userId: string): boolean {
  const { mutedUntil, notifyLevel } = roomNotify(roomId, userId);
  return mutedUntil === null && notifyLevel !== 'none';
}

type Deps = {
  requireUser: (req: FastifyRequest, reply: FastifyReply) => { id: string; display_name: string } | null | undefined;
  isMember: (roomId: string, userId: string) => boolean;
  /** The chat as this person sees it. */
  view: (roomId: string, userId: string) => unknown;
  /** Send the refreshed chat to every device of one person. */
  refresh: (roomId: string, userId: string) => void;
  /** A group changed hands: a line in the chat and the refreshed group for everyone in it. */
  ownerChanged: (roomId: string, actorName: string, ownerId: string) => void;
};

export function registerRoomNotify(app: FastifyInstance, d: Deps): void {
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

  /** Mute this chat for me: { until } in milliseconds, -1 until I turn it off, null to unmute. */
  app.post('/api/rooms/:id/mute', async (req, reply) => {
    const r = room(req, reply);
    if (!r) return reply;
    const until = (req.body as { until?: unknown } | null | undefined)?.until;
    if (until !== null && !(Number.isSafeInteger(until) && (until as number) >= MUTED_FOREVER))
      return reply.code(400).send({ error: 'say until when: a time in milliseconds, -1 for always, or null to unmute' });
    // The older computer clients send 0 for "until I turn it off"; it is kept and handed out as -1.
    setMuted(r.roomId, r.me.id, until === 0 ? MUTED_FOREVER : (until as number | null));
    d.refresh(r.roomId, r.me.id);
    return { room: d.view(r.roomId, r.me.id) };
  });

  /** How much of this chat reaches me: { level: "all" | "mentions" | "none" }. */
  app.post('/api/rooms/:id/notify', async (req, reply) => {
    const r = room(req, reply);
    if (!r) return reply;
    const level = (req.body as { level?: unknown } | null | undefined)?.level as NotifyLevel;
    if (!NOTIFY_LEVELS.includes(level)) return reply.code(400).send({ error: 'level is all, mentions or none' });
    setNotifyLevel(r.roomId, r.me.id, level);
    d.refresh(r.roomId, r.me.id);
    return { room: d.view(r.roomId, r.me.id) };
  });

  /** Hand a group to another member: { userId } (see setOwner for who may). */
  app.post('/api/rooms/:id/owner', async (req, reply) => {
    const r = room(req, reply);
    if (!r) return reply;
    const userId = (req.body as { userId?: unknown } | null | undefined)?.userId;
    try {
      setOwner(r.roomId, r.me.id, userId);
    } catch (e) {
      if (e instanceof MemberError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
    d.ownerChanged(r.roomId, r.me.display_name, userId as string);
    return { room: d.view(r.roomId, r.me.id) };
  });
}
