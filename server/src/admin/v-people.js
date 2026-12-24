import { icon } from './icons.js';
import { ago, api, bytes, button, confirmBox, drawer, h, opens, pageHead, secretDialog, state, tabs, tag, tile, toast } from './ui.js';

const joined = (ms) => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

export async function people(ctx) {
  const { users } = await api('/api/admin/users');
  ctx.setCounts({ users: users.length });
  const me = ctx.state.me.user;
  const admins = users.filter((u) => u.isAdmin && !u.disabled).length;
  let query = '';
  let filter = 'all';
  const listHost = h('div', { class: 'table-wrap' });

  const matches = (u) => {
    if (filter === 'admins' && !u.isAdmin) return false;
    if (filter === 'off' && !u.disabled) return false;
    const q = query.trim().toLowerCase();
    return !q || u.username.toLowerCase().includes(q) || u.displayName.toLowerCase().includes(q);
  };

  function manage(u) {
    const self = u.id === me.id;
    const lastAdmin = u.isAdmin && admins <= 1;
    const blocked = self ? 'This is your own account' : lastAdmin ? 'The only administrator' : null;
    const done = async (fn, text, close) => { try { await fn(); toast(text); close(); ctx.render(); } catch (e) { toast(e.message, true); } };
    const patch = (body) => api(`/api/admin/users/${u.id}`, { method: 'PATCH', body });
    drawer((close) => [
      h('div', { class: 'person' }, tile(u), h('div', null, h('h2', null, u.displayName), u.displayName === u.username ? null : h('div', { class: 'muted' }, u.username))),
      h('div', { class: 'body manage' },
        row('Role', u.isAdmin ? 'Administrator' : 'Member', u.isAdmin
          ? button('Remove admin', { small: true, disabled: lastAdmin, title: lastAdmin ? 'The only administrator' : null, onclick: () => done(() => patch({ isAdmin: false }), 'Done', close) })
          : button('Make admin', { small: true, disabled: u.disabled, title: u.disabled ? 'Switch the account on first' : null, onclick: () => done(() => patch({ isAdmin: true }), 'Done', close) })),
        row('Account', u.disabled ? state('Switched off', 'bad') : state('On', 'good'), u.disabled
          ? button('Switch on', { small: true, onclick: () => done(() => patch({ disabled: false }), 'Switched on', close) })
          : button('Switch off', { small: true, disabled: self || lastAdmin, title: blocked, onclick: async () => {
            if (await confirmBox({ title: `Switch off ${u.username}`, text: 'They are signed out everywhere and cannot sign in until you switch the account on again.', yes: 'Switch off', danger: true })) done(() => patch({ disabled: true }), 'Switched off', close);
          } })),
        row('Two-step sign-in', u.twoStep ? 'On' : 'Off'),
        row('Password', null, button('Reset', { small: true, onclick: async () => {
          if (!(await confirmBox({ title: `Reset the password of ${u.username}`, text: 'They are signed out everywhere. You get a temporary password, shown once.', yes: 'Reset', danger: true }))) return;
          try { const r = await api(`/api/admin/users/${u.id}/reset-password`, { method: 'POST' }); close(); await secretDialog({ title: `Temporary password for ${u.username}, shown once`, value: r.password }); ctx.render(); } catch (e) { toast(e.message, true); }
        } })),
        row('Joined', joined(u.createdAt)), row('Last signed in', ago(u.lastSignIn)), row('Messages', String(u.messages)), row('Backups here', u.backupBytes ? bytes(u.backupBytes) : 'None')
      ),
      h('div', { class: 'actions' }, button('Remove account', { kind: 'danger', disabled: self || lastAdmin, title: blocked, onclick: async () => {
          if (await confirmBox({ title: `Remove ${u.username}`, text: 'The account, its messages, its chat memberships and its backups are deleted for good. Switch the account off instead to only stop them signing in.', yes: 'Remove', danger: true })) done(() => api(`/api/admin/users/${u.id}`, { method: 'DELETE' }), 'Removed', close);
        } }), button('Done', { kind: 'primary', onclick: close })),
    ]);
  }

  const row = (k, v, action) => h('div', { class: 'row' }, h('span', null, k), h('span', { class: 'v num' }, v, action || null));

  function paint() {
    const shown = users.filter(matches);
    if (!shown.length) { listHost.replaceChildren(h('div', { class: 'empty' }, users.length ? 'No one matches' : 'No people')); return; }
    listHost.replaceChildren(h('table', { class: 'brief' },
      h('thead', null, h('tr', null, ['Name', 'Username', 'Role', 'Joined', 'Last signed in', 'Messages', 'Backups', ''].map((t, i) => h('th', { class: i > 4 ? 'r' : '' }, t)))),
      h('tbody', null, shown.map((u) => h('tr', { class: u.disabled ? 'off' : '', ...opens(() => manage(u)) },
        h('td', null, h('div', { class: 'who-cell' }, tile(u), h('div', { class: 'names' }, u.displayName, u.id === me.id ? [' ', tag('You')] : null,
          h('div', { class: 'brief' }, [u.disabled ? 'Switched off' : u.isAdmin ? 'Administrator' : null, u.lastSignIn ? `signed in ${ago(u.lastSignIn)}` : 'never signed in'].filter(Boolean).join(', ').replace(/^s/, 'S'))))),
        h('td', null, u.username),
        h('td', null, u.disabled ? state('Switched off', 'bad') : u.isAdmin ? 'Administrator' : 'Member'),
        h('td', { class: 'num' }, joined(u.createdAt)),
        h('td', null, ago(u.lastSignIn)),
        h('td', { class: 'r num' }, String(u.messages)),
        h('td', { class: 'r num' }, u.backupBytes ? bytes(u.backupBytes) : '-'),
        h('td', { class: 'actions' }, button('Manage', { small: true, onclick: () => manage(u) })))))));
  }

  const filters = tabs('Show', [['all', 'All'], ['admins', 'Administrators'], ['off', 'Switched off']], filter, (v) => { filter = v; paint(); });
  const search = h('input', { class: 'input', type: 'search', placeholder: 'Search people', 'aria-label': 'Search people', oninput: (e) => { query = e.target.value; paint(); } });
  paint();

  return h('div', null,
    pageHead({ title: 'People', actions: button('Invite someone', { kind: 'primary', onclick: () => ctx.go('invites') }) }),
    h('div', { class: 'toolbar' }, h('div', { class: 'search' }, icon('search'), search), filters),
    h('div', { class: 'panel' }, listHost));
}
