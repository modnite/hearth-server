// The Hearth server administration page: sign-in, the shell (header bar and menu) and the router. Plain ES modules, no build step,
// no outside requests.
import { activity, backups, build, invites } from './v-more.js';
import { crashes } from './v-crashes.js';
import { stickers } from './v-stickers.js';
import { overview } from './v-overview.js';
import { people } from './v-people.js';
import { joinDialog, servers } from './v-servers.js';
import { settings } from './v-settings.js';
import { icon } from './icons.js';
import { api, button, h, skeleton, tag, theme, tile } from './ui.js';

theme.apply();

const app = document.getElementById('app');
const state = { info: null, me: null, tab: 'overview', counts: { users: null, invites: null, crashes: null } };

const TABS = [
  { id: 'overview', label: 'Overview', group: 'Server', view: overview },
  { id: 'settings', label: 'Settings', group: 'Server', view: settings },
  { id: 'people', label: 'People', group: 'People', view: people, count: 'users' },
  { id: 'invites', label: 'Invites', group: 'People', view: invites, count: 'invites' },
  { id: 'stickers', label: 'Stickers', group: 'People', view: stickers },
  { id: 'backups', label: 'Backups', group: 'Operate', view: backups },
  { id: 'mirrors', label: 'Mirrors', group: 'Operate', view: servers },
  { id: 'crashes', label: 'Crashes', group: 'Operate', view: crashes, count: 'crashes', alert: true },
  { id: 'activity', label: 'Activity', group: 'Operate', view: activity },
  { id: 'build', label: 'For client builders', group: 'Operate', view: build },
];
const byId = (id) => TABS.find((t) => t.id === id);

// ---------------------------------------------------------------------------------------------- sign-in and first run
function gate(setup) {
  const user = h('input', { class: 'input', id: 'u', type: 'text', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true });
  const pass = h('input', { class: 'input', id: 'p', type: 'password', autocomplete: setup ? 'new-password' : 'current-password', required: true });
  const again = h('input', { class: 'input', id: 'p2', type: 'password', autocomplete: 'new-password', required: true });
  const code = h('input', { class: 'input mono', id: 'c', type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', placeholder: '123 456' });
  const codeField = h('div', { class: 'field', hidden: true }, h('label', { class: 'label', for: 'c' }, 'Two-step code'), code);
  const msg = h('div', { class: 'error-text', role: 'alert', hidden: true });
  const strength = h('div', { class: 'strength', 'data-s': '0', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i'));
  const submit = h('button', { type: 'submit', class: 'btn primary' }, setup ? 'Create administrator' : 'Sign in');

  const score = (v) => (v.length >= 8) + (v.length >= 12) + (/[A-Z]/.test(v) && /[a-z]/.test(v)) + (/\d/.test(v) || /[^A-Za-z0-9]/.test(v));
  if (setup) pass.addEventListener('input', () => { strength.dataset.s = String(Math.min(4, pass.value ? Math.max(1, score(pass.value)) : 0)); });
  const fail = (text, el) => { msg.replaceChildren(text); msg.hidden = false; if (el) { el.setAttribute('aria-invalid', 'true'); el.focus(); } };

  const form = h('form', { novalidate: true, onsubmit: async (e) => {
    e.preventDefault(); msg.hidden = true; [user, pass, again, code].forEach((x) => x.removeAttribute('aria-invalid'));
    if (!user.value.trim()) return fail('Enter a username.', user);
    if (!pass.value) return fail('Enter a password.', pass);
    if (setup && pass.value.length < 8) return fail('Use 8 or more characters.', pass);
    if (setup && pass.value !== again.value) return fail('The two passwords are not the same.', again);
    submit.disabled = true;
    try {
      if (setup) await api('/api/admin/setup', { method: 'POST', body: { username: user.value.trim(), password: pass.value } });
      else await api('/api/auth/login', { method: 'POST', body: { username: user.value.trim(), password: pass.value, code: code.value.trim() || undefined } });
      await boot();
    } catch (err) {
      submit.disabled = false;
      if (err.message.includes('two-step')) { codeField.hidden = false; code.focus(); }
      fail(err.message);
    }
  } },
    h('div', { class: 'field' }, h('label', { class: 'label', for: 'u' }, 'Username'), user),
    h('div', { class: 'field' }, h('label', { class: 'label', for: 'p' }, 'Password'), pass, setup ? strength : null),
    setup ? h('div', { class: 'field' }, h('label', { class: 'label', for: 'p2' }, 'Repeat the password'), again) : null,
    codeField, msg, submit);

  app.replaceChildren(gateScreen(state.info.name, form,
    setup ? h('div', { class: 'links' }, button('This server will be a mirror of another one', { kind: 'quiet', onclick: () => joinDialog(waitForCopy) })) : null));
  user.focus();
}

/** After linking a new server as a mirror: wait for the first copy of the people to arrive, then carry on. */
async function waitForCopy() {
  plainScreen('Copying from the main server', 'This takes a moment. Sign in with an account from the main server when it is done.');
  for (let i = 0; i < 120; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    try { const me = await api('/api/server/info'); if (me.cluster) break; } catch { /* keep waiting */ }
  }
  await boot();
}

function plainScreen(title, text, action) {
  app.replaceChildren(gateScreen(title, h('div', { class: 'pad', style: 'display:grid;gap:12px;justify-items:center;text-align:center' }, text ? h('p', null, text) : null, action)));
}

// Two pictures, one for the light looks and one for the dark ones; admin.css shows the right one.
const logo = (name = 'hearth') => ['-day', ''].map((look) => h('img', { class: `logo ${look ? 'day' : 'night'}`, src: `/admin/${name}${look}.svg`, alt: '', width: 36, height: 36 }));
const gateScreen = (title, card, below) => h('main', { class: 'gate' }, h('div', { class: 'gate-in' }, logo('tile'), h('h1', null, title), h('div', { class: 'panel' }, card), below));

// ---------------------------------------------------------------------------------------------- shell
let content, navEl, sideEl, leaving = [], after = [];

function navLinks() {
  const out = [];
  let g = '';
  for (const t of TABS) {
    if (t.group !== g) { g = t.group; out.push(h('div', { class: 'group' }, g)); }
    out.push(h('a', { href: `#${t.id}`, 'aria-current': state.tab === t.id ? 'page' : false, 'data-tab': t.id, onclick: () => sideEl.classList.remove('open') },
      t.label, t.alert ? (state.counts[t.count] ? h('span', { class: 'count alert num' }, String(state.counts[t.count])) : null)
        : t.count && state.counts[t.count] != null ? h('span', { class: 'count num' }, `(${state.counts[t.count]})`) : null));
  }
  return out;
}

async function signOut() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* the cookie goes away either way */ }
  await boot();
}

function buildShell() {
  const me = state.me.user;
  content = h('div', { id: 'content', class: 'page' });
  navEl = h('nav', { 'aria-label': 'Sections' }, navLinks());
  sideEl = h('aside', { class: 'side' }, navEl);
  const roleBadge = h('span');
  api('/api/admin/cluster').then((c) => { if (c.clustered) roleBadge.replaceChildren(tag(c.role === 'mirror' ? (c.writable ? 'Standing in' : 'Mirror') : 'Main')); }, () => {});
  app.replaceChildren(
    h('a', { class: 'skip', href: '#main', onclick: (e) => { e.preventDefault(); document.getElementById('main').focus(); } }, 'Skip to the content'),
    h('header', { class: 'hdr' },
      h('button', { type: 'button', class: 'bare menu', 'aria-label': 'Menu', onclick: () => sideEl.classList.toggle('open') }, icon('menu')),
      logo(), h('span', { class: 'name' }, state.info.name), h('span', { class: 'ver num' }, state.info.version), roleBadge,
      h('span', { class: 'sp' }), meMenu(me)),
    h('div', { class: 'layout' }, sideEl, h('main', { class: 'main', id: 'main', tabindex: '-1' }, content)));
}

/** The person's own tile and name; it opens the look of the panel and Sign out. */
function meMenu(me) {
  const LOOKS = [['light', 'Light'], ['dark', 'Dark'], ['black', 'Black'], [null, 'Same as device']];
  const pop = h('div', { class: 'pop', role: 'menu', hidden: true });
  const show = (on) => {
    pop.hidden = !on;
    btn.setAttribute('aria-expanded', String(on));
    if (on) pop.replaceChildren(...LOOKS.map(([v, t]) => h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(theme.get() === v), onclick: () => { theme.set(v); show(false); } }, icon('check'), t)),
      h('hr'), h('button', { type: 'button', role: 'menuitem', onclick: signOut }, icon('check'), 'Sign out'));
  };
  const btn = h('button', { type: 'button', class: 'bare', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': `${me.displayName || me.username}: appearance and sign out`, onclick: () => show(pop.hidden) },
    tile({ ...me, status: me.status === 'invisible' ? 'offline' : me.status }), h('span', { class: 'me' }, me.displayName || me.username), h('i', { class: 'caret' }));
  closePop = () => show(false);
  return h('div', { class: 'pop-host' }, btn, pop);
}
let closePop = () => {};
document.addEventListener('click', (e) => {
  if (!e.target.closest('.pop-host')) closePop();
  if (sideEl?.classList.contains('open') && !e.target.closest('.side, .menu')) sideEl.classList.remove('open');
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closePop(); sideEl?.classList.remove('open'); } });

function refreshNav() {
  if (!navEl) return;
  navEl.replaceChildren(...navLinks());
}

const ctx = {
  state,
  focusGroup: null,
  go(tab, group) { ctx.focusGroup = group || null; if (location.hash === `#${tab}`) render(); else location.hash = tab; },
  render: () => render(true),
  setCounts(c) { Object.assign(state.counts, c); refreshNav(); },
  onLeave(fn) { leaving.push(fn); },
  afterRender(fn) { after.push(fn); },
};

/** Each table cell remembers its column heading, so on a phone a row can be shown as a card with the heading beside each value. */
function labelCells(root) {
  for (const table of root.querySelectorAll('table')) {
    const heads = [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim());
    if (!heads.length) continue;
    table.classList.add('stack');
    for (const tr of table.querySelectorAll('tbody tr')) [...tr.children].forEach((td, i) => {
      if (!heads[i]) return;
      td.setAttribute('data-label', heads[i]);
      if (td.childNodes.length > 1 && !td.querySelector('button')) { const span = document.createElement('span'); span.append(...td.childNodes); td.append(span); }
    });
  }
}

let renderToken = 0;
async function render(keepScroll = false) {
  const token = ++renderToken;
  const y = keepScroll ? window.scrollY : 0;
  for (const fn of leaving.splice(0)) { try { fn(); } catch { /* a view's cleanup must not stop the next view */ } }
  after = [];
  refreshNav();
  const tab = byId(state.tab) || TABS[0];
  document.title = `${tab.label} · ${state.info.name}`;
  if (!keepScroll || !content.firstChild) content.replaceChildren(skeleton(4));
  try {
    const el = await tab.view(ctx);
    if (token !== renderToken) return;
    content.replaceChildren(...el.childNodes);
    labelCells(content);
    window.scrollTo(0, y);
    for (const fn of after.splice(0)) { try { fn(); } catch { /* a view's tidy-up must not break the page */ } }
  } catch (err) {
    if (token !== renderToken) return;
    if (err.status === 401 || err.status === 403) return boot();
    content.replaceChildren(h('div', { class: 'banner bad', role: 'alert' }, h('div', { class: 'grow' }, err.message), button('Try again', { small: true, onclick: () => render() })));
  }
}

function route() {
  const [id, group] = decodeURIComponent(location.hash.slice(1)).split('/');
  if (byId(id)) { state.tab = id; if (group) ctx.focusGroup = group; render(); return true; }
  return false;
}
window.addEventListener('hashchange', () => { if (state.me) route(); });

// the overview stays current while it is on screen
setInterval(() => { if (state.me && state.tab === 'overview' && !document.hidden && !document.querySelector('dialog[open]')) render(true); }, 10000);

// ---------------------------------------------------------------------------------------------- start
async function boot() {
  state.me = null; navEl = null;
  try { state.info = await api('/api/server/info'); } catch (err) {
    plainScreen('Cannot reach the server', err.message, button('Try again', { kind: 'primary', onclick: boot }));
    return;
  }
  if (state.info.setupNeeded) return gate(true);
  try { state.me = await api('/api/auth/me'); } catch { return gate(false); }
  if (!state.me.admin) {
    plainScreen('Administrators only', `${state.me.user.username} is not an administrator of this server.`, button('Sign out', { onclick: signOut }));
    return;
  }
  buildShell();
  api('/api/admin/status').then((s) => ctx.setCounts({ users: s.counts.users, invites: s.counts.openInvites, crashes: s.counts.openCrashes }), () => {}); // the counts in the menu, whichever page opens first
  if (!route()) render();
}

boot();
