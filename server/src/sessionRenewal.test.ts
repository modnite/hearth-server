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
import { destroySession, renewSession, requireUser } from './auth.js';
import { registerNativeNotificationRoutes } from './nativeNotifications.js';
import { registerNativeDevice } from './nativeQueue.js';

const DAY = 86_400_000;
const left = (): number => Math.round(((db.prepare("SELECT expires_at AS e FROM sessions WHERE token='s'").get() as { e: number }).e - Date.now()) / DAY);
const signedIn = (days: number): void => {
  db.exec('DELETE FROM users');
  db.prepare("INSERT INTO users(id,username,display_name,password_hash,created_at) VALUES('u','u','U','x',0)").run();
  db.prepare("INSERT INTO sessions(token,user_id,created_at,expires_at) VALUES('s','u',0,?)").run(Date.now() + days * DAY);
};
const server = async () => {
  const app = Fastify();
  await app.register((await import('@fastify/cookie')).default);
  registerNativeNotificationRoutes(app, () => false);
  app.get('/me', async (req, reply) => { if (requireUser(req, reply)) return { ok: true }; });
  app.post('/logout', async (_req, reply) => { destroySession('s', reply); return {}; });
  return app;
};
const me = { url: '/me', headers: { cookie: 'hearth_session=s' } };

describe('a sign-in in use', () => {
  beforeEach(() => signedIn(3));

  it('starts its 30 days again, in the browser too', async () => {
    const app = await server();
    const first = await app.inject(me);
    expect(left()).toBe(30);
    expect(String(first.headers['set-cookie'])).toMatch(/hearth_session=s;.*Max-Age=2592000/);
    expect((await app.inject(me)).headers['set-cookie']).toBeUndefined(); // once a day is enough
  });

  it("is kept by a phone that only waits for messages, and so is the phone's receiver", async () => {
    const { token } = registerNativeDevice('u', 's', 'phone')!;
    const app = await server();
    await app.inject({ url: '/api/native/notifications/events?wait=0', headers: { authorization: `Bearer ${token}` } });
    expect(left()).toBe(30);
    const d = db.prepare('SELECT expires_at AS e FROM native_notification_devices').get() as { e: number };
    expect(Math.round((d.e - Date.now()) / DAY)).toBe(30);
  });

  it('is over for good after signing out', async () => {
    const app = await server();
    await app.inject({ method: 'POST', url: '/logout' });
    expect((await app.inject(me)).statusCode).toBe(401);
    expect(renewSession('s')).toBe(false);
  });

  it('is over for good once it has run out, and is never shortened', async () => {
    signedIn(-1);
    expect((await (await server()).inject(me)).statusCode).toBe(401);
    expect(renewSession('s')).toBe(false);
    signedIn(90);
    expect(renewSession('s')).toBe(false);
    expect(left()).toBe(90);
  });
});
