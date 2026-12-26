import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { db, now, type UserRow } from './db.js';
import { localSessions } from './mirrorSync.js';
import { purgeNativeNotifications, revokeNativeSession } from './nativeQueue.js';

const SESSION_COOKIE = 'hearth_session';
/** Sign-ins have no time limit (che, Dec 26): they end by signing out, a password change or removing the device. The year 9999. */
export const NEVER = 253_402_300_799_000;
/** The longest a browser keeps a cookie; each visit starts it again. */
const COOKIE_SECONDS = 400 * 24 * 60 * 60;
/** Spare sign-ins kept for one sign-in: enough for a few tabs opened together. */
const SPARES = 3;

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1]!, 'hex');
  const expected = Buffer.from(parts[2]!, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(expected, actual);
}

/** Drops sign-ins that ran out under the old 30 and 90 day limits, and lifts the limit from the others (also those copied from an
 *  older server of the group). Called at boot and hourly. */
export function purgeExpiredSessions(): void {
  purgeNativeNotifications();
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now());
  db.prepare('DELETE FROM remember_tokens WHERE expires_at <= ?').run(now());
  for (const table of ['sessions', 'remember_tokens', 'native_notification_devices']) db.prepare(`UPDATE ${table} SET expires_at = ? WHERE expires_at < ?`).run(NEVER, NEVER);
}

/** A new sign-in token for a person, stored. */
export function issueSession(userId: string, spareOf: string | null = null): string {
  const token = crypto.randomBytes(32).toString('hex');
  if (localSessions.size > 500) localSessions.clear();
  localSessions.add(token);
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at, spare_of) VALUES (?, ?, ?, ?, ?)').run(token, userId, now(), NEVER, spareOf);
  return token;
}

/** A second sign-in for another server of the group. It ends with the one it was made from, until it is taken into use. */
export function issueSpare(userId: string, session: string): string {
  const token = issueSession(userId, session);
  db.prepare('DELETE FROM sessions WHERE spare_of = ? AND token NOT IN (SELECT token FROM sessions WHERE spare_of = ? ORDER BY created_at DESC, rowid DESC LIMIT ?)')
    .run(session, session, SPARES);
  return token;
}

export function useSpare(token: string): void {
  db.prepare('UPDATE sessions SET spare_of = NULL WHERE token = ?').run(token);
}

export function createSession(userId: string, reply: FastifyReply): void {
  setSessionCookie(reply, issueSession(userId));
}

export function setSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    // Secure only when the request really came over HTTPS (directly or through a proxy that says so), so a server reached over plain
    // HTTP on a home network still works; a browser would drop a Secure cookie there and nobody could sign in.
    secure: reply.request.protocol === 'https',
    maxAge: COOKIE_SECONDS,
  });
}

export function destroySession(token: string, reply: FastifyReply): void {
  revokeNativeSession(token);
  db.prepare('DELETE FROM sessions WHERE token = ? OR spare_of = ?').run(token, token);
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

function tokenFromCookieHeader(header: string | undefined): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === SESSION_COOKIE) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function userFromToken(token: string | null): UserRow | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ? AND u.disabled = 0`,
    )
    .get(token, now()) as UserRow | undefined;
  return row ?? null;
}

export function currentUser(req: FastifyRequest): UserRow | null {
  return userFromToken(tokenFromCookieHeader(req.headers.cookie));
}

export function requireUser(req: FastifyRequest, reply: FastifyReply): UserRow | null {
  const user = currentUser(req);
  if (!user) {
    reply.code(401).send({ error: 'unauthorized' });
    return null;
  }
  return user;
}

export { SESSION_COOKIE, tokenFromCookieHeader };


// ---- "Remember me on this device" ----------------------------------------------------------------
const sha256 = (v: string): string => crypto.createHash('sha256').update(v).digest('hex');

/** A new remembered device for this user: returns its public id and the secret (shown once, stored only hashed). */
export function createRememberToken(userId: string, label: string): { id: string; token: string } {
  const id = crypto.randomBytes(9).toString('base64url');
  const token = crypto.randomBytes(32).toString('base64url');
  const t = now();
  db.prepare(
    'INSERT INTO remember_tokens (id, user_id, token_hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, userId, sha256(token), label.slice(0, 80), t, t, NEVER);
  return { id, token };
}

/** Use a remembered device's secret: returns the user id and a NEW secret (the old one stops working), or null. */
export function redeemRememberToken(id: string, token: string): { userId: string; token: string } | null {
  const row = db.prepare('SELECT * FROM remember_tokens WHERE id = ?').get(id) as
    | { user_id: string; token_hash: string; expires_at: number }
    | undefined;
  if (!row || row.expires_at <= now()) return null;
  const given = Buffer.from(sha256(token), 'hex');
  const stored = Buffer.from(row.token_hash, 'hex');
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) return null;
  const next = crypto.randomBytes(32).toString('base64url');
  const t = now();
  db.prepare('UPDATE remember_tokens SET token_hash = ?, last_used_at = ?, expires_at = ? WHERE id = ?').run(
    sha256(next),
    t,
    NEVER,
    id,
  );
  return { userId: row.user_id, token: next };
}

/** Forget a remembered device. With the secret (proof you hold it) or as the signed-in owner. */
export function forgetRememberToken(id: string, proof: { token?: string; userId?: string }): boolean {
  const row = db.prepare('SELECT * FROM remember_tokens WHERE id = ?').get(id) as
    | { user_id: string; token_hash: string }
    | undefined;
  if (!row) return false;
  const byOwner = proof.userId !== undefined && proof.userId === row.user_id;
  let byToken = false;
  if (proof.token) {
    const a = Buffer.from(sha256(proof.token), 'hex');
    const b = Buffer.from(row.token_hash, 'hex');
    byToken = a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  if (!byOwner && !byToken) return false;
  db.prepare('DELETE FROM remember_tokens WHERE id = ?').run(id);
  return true;
}

export function purgeExpiredRememberTokens(): void {
  db.prepare('DELETE FROM remember_tokens WHERE expires_at <= ?').run(now());
}
