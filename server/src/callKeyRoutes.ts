import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  callKeyDevices, callMode, claimKey, currentKey, keyDeviceOf, noteCallDevice, registerKeyDevice, TOO_OLD,
  type CallEncryption, type CallNow, type Wrap,
} from './callKeys.js';

export interface CallKeyDeps {
  requireUser(req: FastifyRequest, reply: FastifyReply): { id: string } | null;
  isMember(roomId: string, userId: string): boolean;
  callNow(roomId: string, userId: string, device?: string): CallNow;
  /** Ask the devices in this call to wrap its key for one more device. */
  wantKey(roomId: string, want: { keyId: string; device: string; publicKey: string }): void;
}

const KEY_ID = /^[0-9a-f]{12}$/;
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
const wrapOk = (w: unknown): w is Wrap & { device: string } => {
  const x = w as Partial<Wrap & { device: string }> | null;
  return Boolean(x) && text(x!.device, 128) && text(x!.eph, 64) && text(x!.n, 64) && text(x!.ct, 128);
};

/** The key for this device, asking the others in the call for it when there is none yet. */
function keyFor(deps: CallKeyDeps, roomId: string, userId: string, keyDevice: string, device?: string) {
  const own = keyDeviceOf(userId, keyDevice);
  const now = currentKey(roomId, own ? keyDevice : '', deps.callNow(roomId, userId, device));
  if (now.keyId && !now.wrap && own) deps.wantKey(roomId, { keyId: now.keyId, device: keyDevice, publicKey: own.publicKey });
  return now;
}

/** For the token request: how the call is encrypted, or null when this app is too old to be in it. */
export function callEncryption(deps: CallKeyDeps, roomId: string, userId: string, device: string, body: Record<string, unknown>): CallEncryption | null {
  const knows = body.callKeys === 1 && text(body.keyDevice, 128) && text(body.publicKey, 64);
  noteCallDevice(userId, device, knows);
  const mode = callMode(roomId, deps.callNow(roomId, userId, device));
  if (mode !== 'call') return { mode };
  if (!knows || !registerKeyDevice(userId, body.keyDevice as string, body.publicKey as string)) return null;
  return { mode, ...keyFor(deps, roomId, userId, body.keyDevice as string, device) };
}

export function refuseOld(reply: FastifyReply) {
  // 403 and not 426: the apps already out there show the text of a 403 and stop, anything else they try again for ever.
  return reply.code(403).send({ error: TOO_OLD, code: 'call_encrypted' });
}

export function registerCallKeyRoutes(app: FastifyInstance, deps: CallKeyDeps): void {
  const member = (req: FastifyRequest, reply: FastifyReply): { me: string; roomId: string } | null => {
    const me = deps.requireUser(req, reply);
    if (!me) return null;
    const roomId = (req.params as { id: string }).id;
    if (deps.isMember(roomId, me.id)) return { me: me.id, roomId };
    void reply.code(403).send({ error: 'not a member' });
    return null;
  };

  app.get('/api/rooms/:id/call/devices', async (req, reply) => {
    const m = member(req, reply);
    return m ? { devices: callKeyDevices(m.roomId) } : reply;
  });

  app.get('/api/rooms/:id/call/key', async (req, reply) => {
    const m = member(req, reply);
    if (!m) return reply;
    const { keyDevice } = req.query as { keyDevice?: string };
    if (!text(keyDevice, 128)) return reply.code(400).send({ error: 'keyDevice is required' });
    return keyFor(deps, m.roomId, m.me, keyDevice);
  });

  app.post('/api/rooms/:id/call/key', async (req, reply) => {
    const m = member(req, reply);
    if (!m) return reply;
    const { keyDevice, keyId, wraps } = (req.body ?? {}) as { keyDevice?: string; keyId?: string; wraps?: unknown };
    if (!text(keyDevice, 128) || typeof keyId !== 'string' || !KEY_ID.test(keyId) || !Array.isArray(wraps) || wraps.length > 2000 || !wraps.every(wrapOk)) {
      return reply.code(400).send({ error: 'incomplete call key' });
    }
    const known = new Set(callKeyDevices(m.roomId).map((d) => d.id));
    if (claimKey(m.roomId, keyId, wraps.filter((w) => known.has(w.device))) === null) return reply.code(409).send({ error: 'this call has no key of its own' });
    return keyFor(deps, m.roomId, m.me, keyDevice);
  });
}
