import { api, button, confirmBox, drawer, h, modal, opens, pageHead, plural, state, toast } from './ui.js';

const thumb = (s, size = 96) => h('img', { class: 'sticker-thumb', src: `${s.url}?size=${size}`, alt: s.emoji || 'sticker', loading: 'lazy', width: size, height: size });

const who = (p) => (p.hidden ? state('Nobody', 'bad') : p.isDefault ? state('Everyone', 'good') : state('Anyone who adds it', 'warn'));

/** One picture at a time: the server decodes and re-encodes each, and refuses anything that is not a plain picture. */
async function upload(packId, files, onEach) {
  let ok = 0;
  const failed = [];
  for (const f of files) {
    const form = new FormData();
    form.append('file', f, f.name);
    const res = await fetch(`/api/admin/stickers/packs/${encodeURIComponent(packId)}/stickers`, { method: 'POST', body: form, credentials: 'same-origin' });
    if (res.ok) ok++;
    else failed.push(`${f.name}: ${(await res.json().catch(() => ({}))).error || res.status}`);
    onEach(ok + failed.length, files.length);
  }
  return { ok, failed };
}

async function openPack(p, ctx) {
  const { pack } = await api(`/api/stickers/packs/${encodeURIComponent(p.id)}`);
  const picker = h('input', { type: 'file', accept: 'image/png,image/webp,image/gif,image/jpeg', multiple: true, hidden: true });
  const progress = h('span', { class: 'muted' });
  const d = drawer((close) => [
    h('h2', null, pack.title),
    h('div', { class: 'body' },
      h('div', { class: 'manage' },
        h('div', { class: 'row' }, h('span', null, 'Id'), h('span', { class: 'v' }, pack.id)),
        h('div', { class: 'row' }, h('span', null, 'Author'), h('span', { class: 'v' }, pack.author || '-')),
        h('div', { class: 'row' }, h('span', null, 'Licence'), h('span', { class: 'v' }, pack.licence || '-')),
        h('div', { class: 'row' }, h('span', null, 'Who gets it'), h('span', { class: 'v' }, who(pack)))),
      h('div', { class: 'sticker-grid' }, pack.stickers.map((s) => h('div', { class: 'sticker-cell' }, thumb(s),
        h('button', { class: 'sticker-x', type: 'button', title: 'Remove', 'aria-label': 'Remove', onclick: async () => {
          try { await api(`/api/admin/stickers/packs/${encodeURIComponent(pack.id)}/stickers/${s.id}`, { method: 'DELETE' }); close(); openPack(p, ctx); } catch (e) { toast(e.message, true); }
        } }, '×')))),
      picker, progress),
    h('div', { class: 'actions' },
      button('Delete pack', { kind: 'danger', onclick: async () => {
        if (!(await confirmBox({ title: `Delete ${pack.title}`, text: 'Its stickers disappear from everyone\'s picker. Stickers already sent stay in chats.', yes: 'Delete', danger: true }))) return;
        try { await api(`/api/admin/stickers/packs/${encodeURIComponent(pack.id)}`, { method: 'DELETE' }); close(); toast('Deleted'); ctx.render(); } catch (e) { toast(e.message, true); }
      } }),
      button(pack.hidden ? 'Show' : 'Hide', { onclick: async () => { await save({ ...pack, hidden: !pack.hidden }); close(); ctx.render(); } }),
      button(pack.isDefault ? 'Make optional' : 'Give everyone', { onclick: async () => { await save({ ...pack, isDefault: !pack.isDefault }); close(); ctx.render(); } }),
      button('Add pictures', { onclick: () => picker.click() }),
      button('Done', { kind: 'primary', onclick: close })),
  ]);
  d.el.querySelector('.sheet').classList.add('wide');
  picker.addEventListener('change', async () => {
    const files = [...picker.files];
    if (!files.length) return;
    const r = await upload(pack.id, files, (n, of) => { progress.textContent = `${n} / ${of}`; });
    toast(r.failed.length ? `${r.ok} added, ${r.failed.length} refused: ${r.failed[0]}` : `${plural(r.ok, 'sticker')} added`, r.failed.length > 0);
    d.close();
    openPack(p, ctx);
  });
}

async function save(p) {
  try {
    await api('/api/admin/stickers/packs', { method: 'POST', body: { id: p.id, title: p.title, author: p.author, licence: p.licence, source: p.source, isDefault: p.isDefault, hidden: p.hidden } });
  } catch (e) { toast(e.message, true); throw e; }
}

async function newPack(ctx) {
  const field = (label, attrs = {}) => h('label', { class: 'field' }, h('span', { class: 'label' }, label), h('input', { class: 'input', ...attrs }));
  const id = field('Id', { placeholder: 'my-pack', pattern: '[a-z0-9][a-z0-9-]*', maxlength: '64' });
  const title = field('Title', { maxlength: '80' });
  const author = field('Author', { maxlength: '120' });
  const licence = field('Licence', { maxlength: '200' });
  const source = field('Source', { maxlength: '400' });
  const ok = await modal({ title: 'New sticker pack', body: [id, title, author, licence, source], buttons: [{ label: 'Cancel', value: false }, { label: 'Create', value: true, kind: 'primary' }] });
  if (!ok) return;
  const v = (f) => f.querySelector('input').value.trim();
  try {
    const { pack } = await api('/api/admin/stickers/packs', { method: 'POST', body: { id: v(id), title: v(title), author: v(author), licence: v(licence), source: v(source) } });
    ctx.render();
    openPack(pack, ctx);
  } catch (e) { toast(e.message, true); }
}

export async function stickers(ctx) {
  const { packs } = await api('/api/admin/stickers/packs');
  return h('div', null,
    pageHead({ title: 'Stickers', actions: [button('New pack', { kind: 'primary', onclick: () => newPack(ctx) })] }),
    h('div', { class: 'panel' },
      packs.length
      ? h('div', { class: 'table-wrap' }, h('table', { class: 'fixed brief' },
        h('colgroup', null, ['46%', '13%', '25%', '16%'].map((w) => h('col', { style: `width:${w}` }))),
        h('thead', null, h('tr', null, ['Pack', 'Stickers', 'Who gets it', ''].map((t, i) => h('th', { class: i === 1 ? 'r' : '' }, t)))),
        h('tbody', null, packs.map((p) => h('tr', opens(() => openPack(p, ctx).catch((e) => toast(e.message, true))),
          h('td', null, h('div', { class: 'who-cell' }, p.cover ? thumb(p.cover, 96) : null, h('div', { class: 'names' }, p.title, h('div', { class: 'muted' }, [p.author, (p.licence || '').split(' — ')[0]].filter(Boolean).join(', '))))),
          h('td', { class: 'num r' }, String(p.count)),
          h('td', null, who(p)),
          h('td', { class: 'actions' }, button('Open', { small: true, onclick: () => openPack(p, ctx).catch((e) => toast(e.message, true)) })))))))
      : h('div', { class: 'empty' }, 'No sticker packs yet')));
}
