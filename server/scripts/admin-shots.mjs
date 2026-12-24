// Draws the admin panel screenshots in docs/screenshots from the real panel, with made-up people.
//
//   npm run build && node scripts/admin-shots.mjs [output folder] [--only name,name] [--packs folder-with-sticker-packs]
//
// It starts a server of its own on a throwaway data folder, fills it, and takes the pictures with Playwright (needs `playwright` and its
// Chromium installed globally; it is not a dependency of the server).
import { spawn, spawnSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i < 0 ? null : argv.splice(i, 2)[1]; };
const only = opt('--only')?.split(',');
const packs = opt('--packs');
const out = path.resolve(argv[0] || path.join(root, '..', 'docs', 'screenshots'));
fs.mkdirSync(out, { recursive: true });

const { chromium } = createRequire(path.join(execSync('npm root -g').toString().trim(), 'x.js'))('playwright');
const PORT = 18400, MEDIA = 18401;
const HOST = 'hearth.example';
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-shots-'));
const env = { ...process.env, PORT: String(PORT), DATA_DIR: data, SESSION_SECRET: crypto.randomBytes(24).toString('hex'), HEARTH_SUPERVISED: '1',
  LIVEKIT_API_KEY: 'shots', LIVEKIT_API_SECRET: crypto.randomBytes(24).toString('hex'), LIVEKIT_INTERNAL_URL: `http://127.0.0.1:${MEDIA}` };
const media = http.createServer((_q, r) => r.end('OK')).listen(MEDIA); // stands in for LiveKit, so calls show as ready

const run = (file) => ['--import', path.join(root, 'scripts', 'keep-statements.mjs'), path.join(root, 'dist', file)];
if (packs) spawnSync(process.execPath, [...run('stickerCli.js'), 'import', ...fs.readdirSync(packs).slice(0, 7).map((d) => path.join(packs, d)), '--default'], { env, stdio: 'inherit', cwd: root });
const server = spawn(process.execPath, run('index.js'), { env, stdio: ['ignore', 'ignore', 'inherit'], cwd: root });
const base = `http://127.0.0.1:${PORT}`;
for (let i = 0; ; i++) { try { await fetch(`${base}/api/health`); break; } catch (e) { if (i > 80) throw e; await new Promise((r) => setTimeout(r, 150)); } }

try {
  // ---- people and what they left behind -------------------------------------------------------------------------
  const password = 'shots-shots-shots';
  const setup = await fetch(`${base}/api/admin/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'robin', password, displayName: 'Robin' }) });
  const cookie = setup.headers.getSetCookie().find((c) => c.startsWith('hearth_session=')).split(';')[0];
  const token = cookie.slice(cookie.indexOf('=') + 1);
  const admin = (p, method, body) => fetch(base + p, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  await admin('/api/admin/config', 'PUT', { changes: { serverName: 'Family Hearth', motd: 'Sunday dinner is at six.', registrationKey: 'soup-on-sunday' } });

  const db = new Database(path.join(data, 'hearth.db'));
  const MIN = 60_000, H = 60 * MIN, D = 24 * H, now = Date.now();
  const me = db.prepare('SELECT * FROM users').get();
  db.prepare("UPDATE users SET created_at = ?, avatar_color = '#2f93c4', status = 'online' WHERE id = ?").run(now - 54 * D, me.id);
  const people = [
    ['mira', 'Mira Okafor', '#45c4a0', 'online', 52, 9 * MIN, 1, 0], ['jonas', 'Jonas Weber', '#ffa94d', 'online', 52, 40 * MIN, 0, 0], ['priya', 'Priya Nair', '#f06595', 'busy', 49, 3 * H, 0, 0],
    ['sam', 'Sam Whitlock', '#7c6cff', 'away', 47, 5 * H, 0, 0], ['noor', 'Noor Haddad', '#4dabf7', 'offline', 31, 2 * D, 0, 0], ['lee', 'Lee Castellan', '#8bbf2f', 'offline', 30, 6 * D, 0, 0], ['oldtablet', 'Kitchen tablet', '#8c8078', 'offline', 26, null, 0, 1],
  ].map(([username, name, color, status, days, seen, isAdmin, off]) => ({ id: `shots-${username}`, username, name, color, status, days, seen, isAdmin, off }));
  for (const p of people) {
    db.prepare(`INSERT INTO users (id, username, display_name, password_hash, avatar_color, status, status_message, created_at, is_admin, disabled) VALUES (?, ?, ?, 'x', ?, ?, '', ?, ?, ?)`).run(p.id, p.username, p.name, p.color, p.status, now - p.days * D, p.isAdmin, p.off);
    if (p.seen) db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(`shots-${p.username}`, p.id, now - p.seen, now + 20 * D);
  }
  const all = [{ id: me.id, username: 'robin' }, ...people.filter((p) => !p.off)];
  const share = [412, 655, 388, 241, 197, 88, 34];
  for (let r = 0; r < 9; r++) {
    db.prepare(`INSERT INTO rooms (id, kind, name, created_by, created_at) VALUES (?, ?, '', ?, ?)`).run(`r${r}`, r < 3 ? 'group' : 'dm', me.id, now - 50 * D);
    for (const p of all) db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)').run(`r${r}`, p.id, now - 50 * D);
  }
  db.transaction(() => all.forEach((p, i) => { for (let n = 0; n < share[i]; n++) db.prepare('INSERT INTO messages (id, room_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)').run(`m${i}-${n}`, `r${n % 9}`, p.id, 'hello', now - n * H); }))();
  for (let n = 0; n < 146; n++) db.prepare(`INSERT INTO attachments (id, message_id, room_id, filename, mime, size, created_at) VALUES (?, ?, 'r0', 'photo.webp', 'image/webp', 1, ?)`).run(`a${n}`, `m1-${n}`, now);
  const sparse = (file, size, at) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); fs.truncateSync(file, size); if (at) fs.utimesSync(file, at / 1000, at / 1000); };
  sparse(path.join(data, 'uploads', 'shots.bin'), 1.34e9);
  for (const [who, sizes] of [['mira', [412e6, 398e6, 371e6]], ['jonas', [188e6, 176e6]], ['sam', [96e6]]])
    sizes.forEach((s, i) => { const at = now - i * D - 5 * H; const d = new Date(at).toISOString().slice(0, 10); sparse(path.join(data, 'backups', `shots-${who}`, `hearth-backup-${d}.hearthbackup`), s, at); });
  const code = ['mWc3xT9kQe', 'Zr7uPq2LdA', 'h4NfYs8VbK', 'tJ6gRw1XcM', 'eB9vDk5HnS'];
  [[2 * H, null], [1 * D, null], [30 * D, 'lee'], [31 * D, 'noor'], [47 * D, 'sam']].forEach(([age, by], i) => db.prepare('INSERT INTO invites (code, created_by, created_at, used_by, used_at) VALUES (?, ?, ?, ?, ?)').run(code[i], i === 2 ? 'shots-mira' : me.id, now - age, by && `shots-${by}`, by && now - age + 3 * H));

  const crash = db.prepare(`INSERT INTO crash_reports (id, at, source, kind, app_version, platform, device, signature, message, stack, context, user_id) VALUES (?, ?, 'android', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let c = 0;
  const report = (sig, age, kind, v, plat, dev, msg, stack, who) => crash.run(`c${c++}`, now - age, kind, v, plat, dev, sig, msg, stack, JSON.stringify({ screen: 'Chat' }), `shots-${who}`);
  const video = 'java.lang.IllegalStateException: Decoder released while a frame was waiting', vs = `${video}\n\tat org.hearth.messenger.media.VideoView.onFrame(VideoView.kt:212)\n\tat org.hearth.messenger.media.VideoView.release(VideoView.kt:148)\n\tat org.hearth.messenger.ui.hearth.ViewerKt.HearthViewer(Viewer.kt:96)\n\tat android.os.Handler.dispatchMessage(Handler.java:107)\n\tat android.os.Looper.loop(Looper.java:317)`;
  report('a1', 3 * H, 'crash', '1.22.1', 'Android 15', 'Samsung Galaxy S23', video, vs, 'mira');
  report('a1', 9 * H, 'crash', '1.22.1', 'Android 14', 'Google Pixel 7', video, vs, 'jonas');
  for (let i = 0; i < 3; i++) report('a1', (1 + i) * D, 'crash', '1.22.0', 'Android 15', 'Samsung Galaxy S23', video, vs, 'mira');
  report('a2', 26 * H, 'anr', '1.22.0', 'Android 14', 'Google Pixel 7', 'The app did not respond for 5 s while opening shared media', 'ANR in main\n\tat org.hearth.messenger.data.MediaIndex.load(MediaIndex.kt:71)', 'jonas');

  db.prepare('DELETE FROM admin_log').run();
  [[4 * MIN, 'robin', 'setting', 'motd = Sunday dinner is at six.'], [2 * H, 'robin', 'invite', ''], [1 * D, 'robin', 'invite', ''], [1 * D + H, 'mira', 'resolve-crash', ''], [3 * D, 'robin', 'disable', 'oldtablet'], [5 * D, 'mira', 'setting', 'backupQuotaMb = 8192'], [6 * D, 'robin', 'reset-password', 'lee'], [12 * D, 'robin', 'make-admin', 'mira'], [31 * D, 'robin', 'invite', ''], [54 * D, 'robin', 'setup', '']]
    .reverse().forEach(([age, who, action, detail]) => db.prepare('INSERT INTO admin_log (at, who, action, detail) VALUES (?, ?, ?, ?)').run(now - age, who, action, detail));
  db.close();
  await admin('/api/admin/config', 'PUT', { changes: { backupQuotaMb: '8192' } });
  const fix = new Database(path.join(data, 'hearth.db')); fix.prepare('DELETE FROM admin_log WHERE id = (SELECT MAX(id) FROM admin_log)').run(); fix.close();

  // ---- the pictures ----------------------------------------------------------------------------------------------
  const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1:${PORT}`, '--no-proxy-server'] });
  const problems = [];
  async function shot(name, { tab = 'overview', phone = false, theme = 'light', signedOut = false, height, act } = {}) {
    if (only && !only.includes(name)) return;
    const ctx = await browser.newContext({ viewport: phone ? { width: 390, height: height || 844 } : { width: 1280, height: height || 820 }, deviceScaleFactor: 2, hasTouch: phone, isMobile: phone, colorScheme: 'light', locale: 'en-GB' });
    if (!signedOut) await ctx.addCookies([{ name: 'hearth_session', value: token, domain: HOST, path: '/' }]);
    await ctx.addInitScript((t) => localStorage.setItem('hearth-admin-theme', t), theme);
    const page = await ctx.newPage();
    page.setDefaultTimeout(8000);
    // the folder and the age of this throwaway server are not what a real one shows
    await page.route('**/api/admin/status', async (r) => { const res = await fetch(`${base}/api/admin/status`, { headers: { cookie } }); await r.fulfill({ json: { ...(await res.json()), dataDir: '/data', uptimeSeconds: 12 * 86400 + 5 * 3600 } }); });
    page.on('pageerror', (e) => problems.push(`${name}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error' && !/401/.test(m.text())) problems.push(`${name}: ${m.text()}`); });
    await page.goto(`http://${HOST}/admin#${tab}`, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    if (act) { await act(page); await page.waitForTimeout(350); }
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (wide > 0) problems.push(`${name}: ${wide}px wider than the window`);
    await page.screenshot({ path: path.join(out, `${name}.png`) });
    await ctx.close();
  }
  const open = (text) => (page) => page.locator('tbody tr', { hasText: text }).first().click();
  await shot('overview');
  await shot('overview-dark', { theme: 'dark' });
  await shot('overview-black', { theme: 'black' });
  await shot('people', { tab: 'people', height: 620 });
  await shot('person', { tab: 'people', height: 620, act: open('Priya') });
  await shot('settings', { tab: 'settings' });
  await shot('invites', { tab: 'invites', height: 620 });
  if (packs) { await shot('stickers', { tab: 'stickers' }); await shot('sticker-pack', { tab: 'stickers', act: open('') }); }
  await shot('backups', { tab: 'backups' });
  await shot('mirrors', { tab: 'mirrors', height: 620 });
  await shot('crashes', { tab: 'crashes', height: 620 });
  await shot('crash-detail', { tab: 'crashes', act: open('Decoder') });
  await shot('activity', { tab: 'activity' });
  await shot('client-builders', { tab: 'build' });
  await shot('sign-in', { signedOut: true, height: 620 });
  await shot('phone-overview', { phone: true });
  await shot('phone-menu', { phone: true, theme: 'dark', act: (p) => p.getByRole('button', { name: 'Menu' }).click() });
  await shot('phone-people', { phone: true, tab: 'people' });
  await shot('phone-crashes', { phone: true, tab: 'crashes' });
  await shot('phone-settings', { phone: true, tab: 'settings' });
  await shot('phone-sign-in', { phone: true, signedOut: true });
  if (only) { // not in the README: for looking at while changing the panel
    await shot('look-menu', { act: (p) => p.getByRole('button', { name: /appearance/ }).click() });
    await shot('unsaved', { tab: 'settings', theme: 'dark', act: async (p) => { await p.locator('#s-serverName').fill('The Hearth'); await p.locator('#s-backupQuotaMb').fill('lots'); } });
    await shot('confirm', { tab: 'people', theme: 'black', act: async (p) => { await open('Priya')(p); await p.getByRole('button', { name: 'Remove account' }).click(); } });
    await shot('new-invite', { tab: 'invites', phone: true, act: (p) => p.getByRole('button', { name: 'Create invite code' }).click() });
    await shot('add-mirror', { tab: 'mirrors', act: (p) => p.getByRole('button', { name: 'Add a mirror' }).click() });
    await shot('phone-person', { tab: 'people', phone: true, act: (p) => p.locator('tbody tr', { hasText: 'Mira' }).click() });
    await shot('phone-invites', { tab: 'invites', phone: true });
    await shot('narrow', { tab: 'activity', phone: true, theme: 'dark' });
  }
  await browser.close();
  if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1; } else console.log(`pictures in ${out}`);
} finally {
  server.kill(); media.close();
  await new Promise((r) => server.once('exit', r));
  fs.rmSync(data, { recursive: true, force: true });
}
