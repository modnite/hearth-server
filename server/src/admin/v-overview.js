import { icon } from './icons.js';
import { sparkline } from './charts.js';
import { api, bytes, button, confirmBox, copy, duration, h, megabytes, pageHead, toast } from './ui.js';

const DISMISSED = 'hearth-admin-checklist-dismissed';
const dismissed = () => { try { return localStorage.getItem(DISMISSED) === '1'; } catch { return false; } };

// A short history of the server's memory and how many people are signed in, kept while this page is open.
const history = { memory: [], signedIn: [] };
const remember = (s) => {
  history.memory.push(s.memoryMb); history.signedIn.push(s.counts.signedIn);
  for (const k of Object.keys(history)) if (history[k].length > 90) history[k].shift();
};

const figure = (label, value) => h('div', { class: 'figure' }, h('b', { class: 'num' }, String(value)), h('span', null, label));
const service = (title, text, kind = '') => h('div', { class: 'svc ' + kind }, h('i', { class: 'sq' }), h('span', { class: 'svc-t' }, title), h('span', { class: 'svc-s' }, text));
const kv = (rows) => h('div', { class: 'kv' }, rows.map(([k, v]) => h('div', null, h('span', null, k), h('span', { class: 'v num' }, v))));

export async function overview(ctx) {
  const [s, info] = await Promise.all([api('/api/admin/status'), api('/api/server/info')]);
  ctx.state.info = info;
  ctx.setCounts({ users: s.counts.users, invites: s.counts.openInvites, crashes: s.counts.openCrashes });
  remember(s);
  const origin = location.origin;

  const banners = [];
  if (!s.secrets.sessionSecretChanged) banners.push({ text: 'SESSION_SECRET is still the built-in default. Set a long random value in the server environment.' });
  if (s.calls.configured && !s.calls.reachable) banners.push({ text: 'LiveKit is set up, but this server cannot reach it. Calls will fail.', action: ['Calls settings', () => ctx.go('settings', 'Calls')] });
  if (info.registration === 'open') banners.push({ text: 'Anyone who can reach this server can create an account.', action: ['Change', () => ctx.go('settings', 'Joining')] });

  const steps = [
    { done: true, t: 'Create the administrator' },
    { done: info.name !== 'Hearth', t: 'Name the server', go: ['Settings', () => ctx.go('settings', 'Server')] },
    { done: s.counts.users > 1, t: 'Invite the first person', go: ['Invites', () => ctx.go('invites')] },
    { done: s.calls.configured, t: 'Set up voice and video', go: ['Calls settings', () => ctx.go('settings', 'Calls')] },
    { done: s.push.configured, t: 'Turn on notifications', go: ['Notification settings', () => ctx.go('settings', 'Notifications')] },
  ];
  const doneCount = steps.filter((x) => x.done).length;
  const showList = !dismissed() && doneCount < steps.length;

  const total = s.storageBytes.uploads + s.storageBytes.backups + s.storageBytes.database;
  const parts = [['Shared files', s.storageBytes.uploads, 'var(--c1)'], ['Backups', s.storageBytes.backups, 'var(--c2)'], ['Database', s.storageBytes.database, 'var(--c3)']];
  const callsState = s.calls.configured ? (s.calls.reachable ? ['Ready', 'good'] : ['Unreachable', 'bad']) : ['Off'];

  return h('div', null,
    pageHead({ title: 'Overview', actions: s.supervised ? button('Restart server', { kind: 'danger', onclick: async () => {
      if (!(await confirmBox({ title: 'Restart the server', text: 'People are disconnected for a few seconds and reconnect by themselves.', yes: 'Restart', danger: true }))) return;
      try { await api('/api/admin/restart', { method: 'POST' }); toast('Restarting. This page reconnects by itself.'); setTimeout(() => ctx.render(), 6000); } catch (e) { toast(e.message, true); }
    } }) : null }),
    banners.length ? h('div', { class: 'banners' }, banners.map((b) => h('div', { class: 'banner', role: 'note' }, h('div', { class: 'grow' }, b.text), b.action ? button(b.action[0], { small: true, onclick: b.action[1] }) : null))) : null,

    h('div', { class: 'panel figures' },
      figure(s.counts.users === 1 ? 'Person' : 'People', s.counts.users), figure('Signed in', s.counts.signedIn), figure('Chats', s.counts.rooms),
      figure('Messages', s.counts.messages.toLocaleString()), figure('Files shared', s.counts.attachments.toLocaleString())),

    h('div', { class: 'panel' }, h('div', { class: 'ph' }, 'Services'),
      h('div', { class: 'svcs' },
        service('Voice and video', ...callsState),
        service('Push notifications', ...(s.push.configured ? ['On', 'good'] : ['Off'])),
        service('Backups kept here', ...(info.features.backups ? [`${megabytes(info.limits.backupQuotaMb)} each`, 'good'] : ['Off'])),
        service('Browser proxy', ...(info.features.browser ? ['On', 'good'] : ['Off'])),
        service('Session secret', ...(s.secrets.sessionSecretChanged ? ['Set', 'good'] : ['Default', 'warn'])),
        service('Joining', ...(info.registration === 'open' ? ['Open', 'warn'] : [info.houseKey ? 'Invite or house key' : 'Invite only', 'good'])))),

    h('div', { class: 'cols' },
      h('div', { class: 'panel' }, h('div', { class: 'ph' }, 'Activity'),
        h('div', { class: 'charts' },
          h('div', null, h('div', { class: 'chart-h' }, h('span', null, 'Signed in'), h('strong', { class: 'num' }, String(s.counts.signedIn))), sparkline(history.signedIn)),
          h('div', null, h('div', { class: 'chart-h' }, h('span', null, 'Server memory'), h('strong', { class: 'num' }, `${s.memoryMb} MB`)), sparkline(history.memory)))),
      h('div', { class: 'panel' }, h('div', { class: 'ph' }, 'Storage', h('span', { class: 'meta num' }, bytes(total))),
        h('div', { class: 'storage' },
          h('div', { class: 'bar', 'aria-hidden': 'true' }, parts.filter(([, v]) => v > 0).map(([, v, c]) => h('span', { style: `--c:${c};flex:${v} 0 0` }))),
          h('div', null, parts.map(([n, v, c]) => h('div', { class: 'lg' }, h('i', { class: 'swatch', style: `--c:${c}` }), h('span', { class: 'lg-n' }, n), h('span', { class: 'num' }, bytes(v)))))))),

    h('div', { class: 'cols' },
      h('div', { class: 'panel' }, h('div', { class: 'ph' }, 'Server'),
        kv([
          ['Address', [origin, button('Copy', { small: true, onclick: () => copy(origin, 'Address copied') })]],
          ['Version', `${s.version} (API ${s.apiVersion})`],
          ['Up for', duration(s.uptimeSeconds)],
          ['Runtime', `Node ${s.node}, ${s.platform}`],
          ['Data folder', s.dataDir],
        ])),
      showList ? h('div', { class: 'panel' },
        h('div', { class: 'ph' }, 'Setup', h('span', { class: 'meta' }, `${doneCount} of ${steps.length}`, h('button', { type: 'button', class: 'btn quiet sm icon-only', title: 'Dismiss', 'aria-label': 'Dismiss the setup list', onclick: () => { try { localStorage.setItem(DISMISSED, '1'); } catch { /* ignore */ } ctx.render(); } }, icon('close')))),
        h('div', { class: 'meter' }, h('span', { style: `width:${(doneCount / steps.length) * 100}%` })),
        h('div', { class: 'steps' }, steps.map((x) => h('div', { class: 'step' + (x.done ? ' done' : '') }, h('i', { class: 'box' }, x.done ? icon('check') : null), h('span', { class: 'step-t' }, x.t), !x.done && x.go ? button(x.go[0], { small: true, onclick: x.go[1] }) : null)))) : h('div', { class: 'panel' }, h('div', { class: 'ph' }, 'Waiting'),
        kv([['Unused invites', [String(s.counts.openInvites), button('Invites', { small: true, onclick: () => ctx.go('invites') })]], ['Open crashes', [String(s.counts.openCrashes), button('Crashes', { small: true, onclick: () => ctx.go('crashes') })]],
          ['Administrators', String(s.counts.admins)], ['Accounts switched off', String(s.counts.disabled)]]))));
}
