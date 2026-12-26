import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', async () => {
  const Database = (await import('better-sqlite3')).default;
  const fs = await import('node:fs');
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const source = fs.readFileSync(new URL('./db.ts', import.meta.url), 'utf8');
  db.exec(source.match(/db\.exec\(`([\s\S]*?)`\);/)![1]!);
  return { db, now: () => Date.now(), isMember: () => true };
});

import { db } from './db.js';
import { createRememberToken, destroySession, issueSession, issueSpare, NEVER, purgeExpiredSessions, redeemRememberToken, requireUser, useSpare, userFromToken } from './auth.js';
import { registerNativeDevice } from './nativeQueue.js';

const DAY = 86_400_000;
const ends = (table: string): number[] => (db.prepare(`SELECT expires_at AS e FROM ${table}`).all() as { e: number }[]).map((r) => r.e);

describe('sign-ins', () => {
  beforeEach(() => {
    vi.useRealTimers();
    db.exec('DELETE FROM users');
    db.prepare("INSERT INTO users(id,username,display_name,password_hash,created_at) VALUES('u','u','U','x',0)").run();
  });

  it('still work after ten years without use, remembered computers and phones too', () => {
    const s = issueSession('u');
    const remembered = createRememberToken('u', 'pc');
    registerNativeDevice('u', s, 'phone');
    vi.useFakeTimers({ now: Date.now() + 3650 * DAY });
    purgeExpiredSessions();
    expect(userFromToken(s)?.id).toBe('u');
    expect(redeemRememberToken(remembered.id, remembered.token)?.userId).toBe('u');
    expect(ends('native_notification_devices')).toEqual([NEVER]);
  });

  it('made before this lose their time limit, and one that had run out stays over', () => {
    const add = db.prepare("INSERT INTO sessions(token,user_id,created_at,expires_at) VALUES(?,'u',0,?)");
    add.run('phone', Date.now() + 3 * DAY);
    registerNativeDevice('u', 'phone', 'phone');
    add.run('gone', Date.now() - 1);
    purgeExpiredSessions();
    expect(ends('sessions')).toEqual([NEVER]);
    expect(ends('native_notification_devices')).toEqual([NEVER]);
    expect(userFromToken('phone')?.id).toBe('u');
    expect(userFromToken('gone')).toBeNull();
  });

  it('end for good by signing out, with their spares and the phone', async () => {
    const s = issueSession('u');
    const spares = [1, 2, 3, 4, 5].map(() => issueSpare('u', s));
    expect(spares.map((t) => Boolean(userFromToken(t)))).toEqual([false, false, true, true, true]);
    useSpare(spares[4]!); // a sign-in of its own on another server now
    registerNativeDevice('u', s, 'phone');
    const app = Fastify();
    await app.register((await import('@fastify/cookie')).default);
    app.get('/me', async (req, reply) => { if (requireUser(req, reply)) return {}; });
    app.post('/logout', async (_req, reply) => { destroySession(s, reply); return {}; });
    await app.inject({ method: 'POST', url: '/logout' });
    expect((await app.inject({ url: '/me', headers: { cookie: `hearth_session=${s}` } })).statusCode).toBe(401);
    expect(spares.map((t) => Boolean(userFromToken(t)))).toEqual([false, false, false, false, true]);
    expect(ends('native_notification_devices')).toEqual([]);
  });
});
