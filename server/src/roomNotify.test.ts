import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', async () => {
  const Database = (await import('better-sqlite3')).default;
  const fs = await import('node:fs');
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const source = fs.readFileSync(new URL('./db.ts', import.meta.url), 'utf8');
  db.exec(source.match(/db\.exec\(`([\s\S]*?)`\);/)![1]!);
  // Someone who was in a chat before these settings existed: the migration has to keep them.
  db.exec("INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES ('old', 'old', 'Old', 'x', 1); INSERT INTO rooms (id, kind, created_at) VALUES ('r0', 'group', 1); INSERT INTO room_members (room_id, user_id, joined_at, last_read_at) VALUES ('r0', 'old', 1, 7);");
  const isMember = (room: string, user: string) => Boolean(db.prepare('SELECT 1 FROM room_members WHERE room_id=? AND user_id=?').get(room, user));
  const memberIds = (room: string) => (db.prepare('SELECT user_id FROM room_members WHERE room_id=?').all(room) as { user_id: string }[]).map((r) => r.user_id);
  return { db, now: () => 1000, isMember, memberIds, publicUser: (u: unknown) => u };
});
vi.mock('./nativeQueue.js', () => ({ revokeNativeSession: () => {}, purgeNativeNotifications: () => {} }));

import { db, isMember } from './db.js';
import { messageReaches, MUTED_FOREVER, nudgeReaches, registerRoomNotify, roomNotify, setMuted, setNotifyLevel } from './roomNotify.js';

const migrated = { ...roomNotify('r0', 'old'), ...(db.prepare("SELECT last_read_at FROM room_members WHERE user_id = 'old'").get() as object) };

const refreshed: string[] = [];
const handed: string[] = [];
const makerOf = (room: string) => (db.prepare('SELECT created_by FROM rooms WHERE id = ?').get(room) as { created_by: string }).created_by;

/** Post as a person; null means signed out. */
const post = async (who: string | null, url: string, payload?: object) => {
  const app = Fastify();
  registerRoomNotify(app, {
    requireUser: (_req, reply) => {
      if (who) return { id: who, display_name: who };
      reply.code(401).send({ error: 'sign in' });
      return null;
    },
    isMember,
    view: (id, user) => ({ id, createdBy: makerOf(id), ...roomNotify(id, user) }),
    refresh: (id, user) => refreshed.push(`${id}:${user}`),
    ownerChanged: (id, actor, owner) => handed.push(`${id}:${actor}>${owner}`),
  });
  const res = await app.inject({ method: 'POST', url, payload });
  await app.close();
  return { status: res.statusCode, room: res.json().room };
};

beforeEach(() => {
  refreshed.length = handed.length = 0;
  db.exec('DELETE FROM room_members; DELETE FROM rooms; DELETE FROM users;');
  for (const u of ['ann', 'bob', 'cat', 'eve'])
    db.prepare("INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES (?, ?, ?, 'x', 1)").run(u, u, u === 'bob' ? 'Robert' : u);
  for (const [id, kind, maker] of [['g1', 'group', 'ann'], ['g0', 'group', null], ['d1', 'dm', 'ann']]) {
    db.prepare('INSERT INTO rooms (id, kind, created_by, created_at) VALUES (?, ?, ?, 1)').run(id, kind, maker);
    for (const u of ['ann', 'bob', 'cat']) db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, 1)').run(id, u);
  }
});

const text = (body: string, encrypted = false) => ({ body, encrypted });

describe('migration', () => {
  it('leaves people already in a chat unmuted, on "all", with the rest of their row intact', () => {
    expect(migrated).toEqual({ mutedUntil: null, notifyLevel: 'all', last_read_at: 7 });
  });
});

describe('muting', () => {
  it('mutes until a moment, for ever, and not at all, for me alone', async () => {
    expect((await post('ann', '/api/rooms/g1/mute', { until: 5000 })).room.mutedUntil).toBe(5000);
    expect((await post('ann', '/api/rooms/g1/mute', { until: -1 })).room.mutedUntil).toBe(-1);
    expect(roomNotify('g1', 'bob').mutedUntil).toBeNull();
    expect(roomNotify('g0', 'ann').mutedUntil).toBeNull();
    expect((await post('ann', '/api/rooms/g1/mute', { until: null })).room.mutedUntil).toBeNull();
    expect(refreshed).toEqual(['g1:ann', 'g1:ann', 'g1:ann']);
  });

  it('hands out the older clients\' 0 as -1, and a mute that has run out as none', async () => {
    expect((await post('ann', '/api/rooms/g1/mute', { until: 0 })).room.mutedUntil).toBe(MUTED_FOREVER);
    expect((await post('ann', '/api/rooms/g1/mute', { until: 1000 })).room.mutedUntil).toBeNull();
    expect(roomNotify('g1', 'ann', 999).mutedUntil).toBe(1000);
  });

  it('refuses nonsense, strangers and the signed out', async () => {
    for (const body of [undefined, {}, { until: 'soon' }, { until: -2 }, { until: 1.5 }]) expect((await post('ann', '/api/rooms/g1/mute', body)).status).toBe(400);
    expect((await post('eve', '/api/rooms/g1/mute', { until: -1 })).status).toBe(403);
    expect((await post(null, '/api/rooms/g1/mute', { until: -1 })).status).toBe(401);
    expect(refreshed).toEqual([]);
  });
});

describe('notify level', () => {
  it('is kept per person and sent to their devices', async () => {
    for (const level of ['mentions', 'none', 'all']) expect((await post('ann', '/api/rooms/g1/notify', { level })).room.notifyLevel).toBe(level);
    expect(refreshed).toHaveLength(3);
    expect(roomNotify('g1', 'bob').notifyLevel).toBe('all');
  });

  it('refuses other levels, strangers and the signed out', async () => {
    for (const body of [undefined, { level: 'some' }, { level: null }]) expect((await post('ann', '/api/rooms/g1/notify', body)).status).toBe(400);
    expect((await post('eve', '/api/rooms/g1/notify', { level: 'none' })).status).toBe(403);
    expect((await post(null, '/api/rooms/g1/notify', { level: 'none' })).status).toBe(401);
  });
});

describe('what gets pushed', () => {
  it('nothing from a muted chat, until the mute ends', () => {
    expect(messageReaches('g1', 'bob', text('hi'))).toBe(true);
    setMuted('g1', 'bob', MUTED_FOREVER);
    expect(messageReaches('g1', 'bob', text('bob!'))).toBe(false);
    expect(nudgeReaches('g1', 'bob')).toBe(false);
    setMuted('g1', 'bob', 1000);
    expect(messageReaches('g1', 'bob', text('hi'))).toBe(true);
    expect(nudgeReaches('g1', 'bob')).toBe(true);
  });

  it('on "mentions", what names me or can\'t be read, and nudges', () => {
    setNotifyLevel('g1', 'bob', 'mentions');
    expect(messageReaches('g1', 'bob', text('hi all'))).toBe(false);
    expect(messageReaches('g1', 'bob', text('hey @BOB'))).toBe(true);
    expect(messageReaches('g1', 'bob', text('ask robert'))).toBe(true);
    expect(messageReaches('g1', 'bob', text('', true))).toBe(true);
    expect(nudgeReaches('g1', 'bob')).toBe(true);
    setMuted('g1', 'bob', MUTED_FOREVER);
    expect(messageReaches('g1', 'bob', text('bob'))).toBe(false);
  });

  it('on "none", nothing', () => {
    setNotifyLevel('g1', 'bob', 'none');
    expect(messageReaches('g1', 'bob', text('bob', true))).toBe(false);
    expect(nudgeReaches('g1', 'bob')).toBe(false);
  });
});

describe('handing a group on', () => {
  it('lets the maker choose another member, once', async () => {
    expect((await post('ann', '/api/rooms/g1/owner', { userId: 'bob' })).room.createdBy).toBe('bob');
    expect(handed).toEqual(['g1:ann>bob']);
    expect((await post('ann', '/api/rooms/g1/owner', { userId: 'cat' })).status).toBe(403);
  });

  it('lets any member name the maker of a group that has none recorded', async () => {
    expect((await post('bob', '/api/rooms/g0/owner', { userId: 'cat' })).room.createdBy).toBe('cat');
  });

  it('refuses everything else', async () => {
    expect((await post('bob', '/api/rooms/g1/owner', { userId: 'bob' })).status).toBe(403);
    expect((await post('eve', '/api/rooms/g1/owner', { userId: 'eve' })).status).toBe(403);
    expect((await post(null, '/api/rooms/g1/owner', { userId: 'bob' })).status).toBe(401);
    expect((await post('ann', '/api/rooms/g1/owner', { userId: 'eve' })).status).toBe(404);
    for (const body of [undefined, {}, { userId: 'ann' }]) expect((await post('ann', '/api/rooms/g1/owner', body)).status).toBe(400);
    expect((await post('ann', '/api/rooms/d1/owner', { userId: 'bob' })).status).toBe(400);
    expect(makerOf('g1')).toBe('ann');
    expect(handed).toEqual([]);
  });
});
