import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'hearth-callkeys-'));
const { db, isMember } = await import('./db.js');
const k = await import('./callKeys.js');
const r = await import('./callKeyRoutes.js');

const DAY = 24 * 60 * 60_000;
const LATER = Date.now() + 10 * 60_000; // past the settling time after a start
let now = { live: true, others: false };
let wanted: string[] = [];
const deps = {
  requireUser: (req: { headers: Record<string, unknown> }) => ({ id: String(req.headers.who) }),
  isMember,
  callNow: () => now,
  wantKey: (room: string, w: { keyId: string; device: string }) => void wanted.push(`${room}:${w.keyId}:${w.device}`),
} as unknown as import('./callKeyRoutes.js').CallKeyDeps;
const token = (who: string, room = 'plain') => r.callEncryption(deps, room, who, `${who}-app`, { callKeys: 1, keyDevice: `${who}-key`, publicKey: `pub-${who}` });
const oldToken = (who: string, room = 'plain') => r.callEncryption(deps, room, who, `${who}-app`, {});
const wrap = (device: string, eph = 'e') => ({ device, eph, n: 'n', ct: 'c' });
const A = 'aaaaaaaaaaaa';
const B = 'bbbbbbbbbbbb';

beforeEach(() => {
  delete process.env.CALL_ENCRYPTION;
  now = { live: true, others: false };
  wanted = [];
  db.exec('DELETE FROM call_keys; DELETE FROM call_devices; DELETE FROM e2ee_devices; DELETE FROM room_members; DELETE FROM rooms; DELETE FROM users;');
  for (const u of ['ann', 'bob', 'eve']) db.prepare("INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES (?, ?, ?, 'x', 1)").run(u, u, u);
  for (const [id, enc] of [['plain', 0], ['sealed', 1]] as const) {
    db.prepare('INSERT INTO rooms (id, kind, created_by, created_at, encrypted) VALUES (?, ?, ?, 1, ?)').run(id, 'dm', 'ann', enc);
    for (const u of ['ann', 'bob']) db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, 1)').run(id, u);
  }
  for (const u of ['ann', 'bob']) k.noteCallDevice(u, `${u}-app`, true);
});

describe('which way a call is encrypted', () => {
  it('gives the call its own key when every app knows how, in plain and encrypted chats', () => {
    expect(token('ann')).toEqual({ mode: 'call', keyId: null, wrap: null });
    expect(token('ann', 'sealed')!.mode).toBe('call');
  });
  it('stays with the old way while anyone has an old app', () => {
    k.noteCallDevice('bob', 'bob-xp', false);
    expect(token('ann')).toEqual({ mode: 'none' });
    expect(token('ann', 'sealed')).toEqual({ mode: 'chat' });
  });
  it('forgets an old app that was not opened for two weeks', () => {
    k.noteCallDevice('bob', 'bob-xp', false, Date.now() - 15 * DAY);
    expect(token('ann')!.mode).toBe('call');
  });
  it('counts someone it has never seen as an old app until it has watched for two weeks', () => {
    db.exec("DELETE FROM call_devices WHERE user_id = 'bob'");
    expect(k.everyoneHasCallKeys('plain')).toBe(false);
    expect(k.everyoneHasCallKeys('plain', Date.now() + 1000)).toBe(false);
    k.noteCallDevice('eve', 'eve-app', true, Date.now() - 20 * DAY);
    expect(k.everyoneHasCallKeys('plain')).toBe(true);
  });
  it('keeps to one way until the call ends', () => {
    k.noteCallDevice('bob', 'bob-xp', false);
    expect(token('ann')!.mode).toBe('none');
    k.noteCallDevice('bob', 'bob-xp', true);
    expect(token('bob')!.mode).toBe('none');
    k.forgetCallKey('plain');
    expect(token('bob')!.mode).toBe('call');
  });
  it('turns an old app away from a call with its own key, and lets it into others', () => {
    expect(token('ann')!.mode).toBe('call');
    expect(oldToken('bob')).toBeNull();
    k.forgetCallKey('plain');
    expect(oldToken('bob')).toEqual({ mode: 'none' });
  });
  it('can be set to always and to off', () => {
    process.env.CALL_ENCRYPTION = 'always';
    k.noteCallDevice('bob', 'bob-xp', false);
    expect(token('ann')!.mode).toBe('call');
    k.forgetCallKey('plain');
    process.env.CALL_ENCRYPTION = 'off';
    expect(token('ann')!.mode).toBe('none');
  });
  it('leaves a call that was going on before a restart the way it is', () => {
    k.adoptCall('plain');
    expect(token('ann')).toEqual({ mode: 'none' });
    k.forgetCallKey('plain');
    token('ann');
    k.claimKey('plain', A, [wrap('ann-key')]);
    k.adoptCall('plain');
    expect(token('ann')).toMatchObject({ mode: 'call', keyId: A });
  });
  it('decides anew when the call never came to be', () => {
    k.noteCallDevice('bob', 'bob-xp', false);
    token('ann');
    k.noteCallDevice('bob', 'bob-xp', true);
    expect(k.callMode('plain', { live: false, others: false })).toBe('none');
    expect(k.callMode('plain', { live: true, others: false }, LATER)).toBe('none');
    expect(k.callMode('plain', { live: false, others: false }, LATER)).toBe('call');
  });
});

describe('the key', () => {
  it('goes to the first who claims it', () => {
    token('ann');
    token('bob');
    expect(k.claimKey('plain', A, [wrap('ann-key'), wrap('bob-key')])).toBe(A);
    expect(k.claimKey('plain', B, [wrap('ann-key', 'other')])).toBe(A);
    expect(token('bob')).toEqual({ mode: 'call', keyId: A, wrap: { eph: 'e', n: 'n', ct: 'c' } });
    expect(wanted).toEqual([]);
  });
  it('keeps the first wrap for a device', () => {
    token('ann');
    k.claimKey('plain', A, [wrap('bob-key')]);
    k.claimKey('plain', A, [wrap('bob-key', 'bad')]);
    expect(k.currentKey('plain', 'bob-key', now).wrap!.eph).toBe('e');
  });
  it('is asked for when a device has no wrap', () => {
    token('ann');
    k.claimKey('plain', A, [wrap('ann-key')]);
    now = { live: true, others: true };
    expect(token('bob')).toEqual({ mode: 'call', keyId: A, wrap: null });
    expect(wanted).toEqual([`plain:${A}:bob-key`]);
  });
  it('is not taken by a device that belongs to someone else', () => {
    token('ann');
    expect(r.callEncryption(deps, 'plain', 'bob', 'bob-app', { callKeys: 1, keyDevice: 'ann-key', publicKey: 'x' })).toBeNull();
    expect(db.prepare("SELECT public_key AS p FROM e2ee_devices WHERE id = 'ann-key'").get()).toEqual({ p: 'pub-ann' });
  });
  it('follows an app to the account that signs in on it next', () => {
    token('ann');
    expect(r.callEncryption(deps, 'plain', 'bob', 'bob-app', { callKeys: 1, keyDevice: 'ann-key', publicKey: 'pub-ann' })).toMatchObject({ mode: 'call' });
    expect(k.keyDeviceOf('bob', 'ann-key')).toBeTruthy();
  });
  it('has no claim in a call without its own key', () => {
    k.adoptCall('plain');
    expect(k.claimKey('plain', A, [])).toBeNull();
  });
});

describe('the addresses', () => {
  const ask = async (who: string, method: 'GET' | 'POST', url: string, payload?: object) => {
    const app = Fastify();
    r.registerCallKeyRoutes(app, deps);
    const res = await app.inject({ method, url, payload, headers: { who } });
    await app.close();
    return { status: res.statusCode, body: res.json() };
  };
  it('list the devices, take a key and hand it out', async () => {
    token('ann');
    token('bob');
    r.callEncryption(deps, 'plain', 'eve', 'eve-app', { callKeys: 1, keyDevice: 'eve-key', publicKey: 'p' });
    expect((await ask('ann', 'GET', '/api/rooms/plain/call/devices')).body.devices.map((d: { id: string }) => d.id).sort()).toEqual(['ann-key', 'bob-key']);
    const made = await ask('ann', 'POST', '/api/rooms/plain/call/key', { keyDevice: 'ann-key', keyId: A, wraps: [wrap('ann-key'), wrap('bob-key'), wrap('eve-key')] });
    expect(made.body).toMatchObject({ keyId: A, wrap: { eph: 'e' } });
    expect((await ask('bob', 'GET', '/api/rooms/plain/call/key?keyDevice=bob-key')).body.wrap).toBeTruthy();
    expect(db.prepare("SELECT COUNT(*) AS c FROM call_key_wraps WHERE device = 'eve-key'").get()).toEqual({ c: 0 });
  });
  it("don't hand out another person's wrap, and need membership", async () => {
    token('ann');
    k.claimKey('plain', A, [wrap('ann-key')]);
    expect((await ask('bob', 'GET', '/api/rooms/plain/call/key?keyDevice=ann-key')).body).toEqual({ keyId: A, wrap: null });
    expect((await ask('eve', 'GET', '/api/rooms/plain/call/key?keyDevice=eve-key')).status).toBe(403);
    expect((await ask('ann', 'POST', '/api/rooms/plain/call/key', { keyDevice: 'ann-key', keyId: 'zz', wraps: [] })).status).toBe(400);
  });
});
