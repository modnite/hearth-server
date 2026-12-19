/**
 * Sticker packs from the command line, run where the server runs (inside the container: `node dist/stickerCli.js ...`).
 *
 *   import <folder> [<folder> ...] [--default]   folders with pack.json and pictures (see StickerStore.importFolder)
 *   list                                         packs with their sticker counts
 *   set <pack> default|optional|hidden|shown     who gets a pack
 *   remove <pack>                                deletes a pack and its stickers
 *
 * Apps notice new packs the next time they open the sticker picker.
 */
import { db } from './db.js';
import { env } from './env.js';
import { StickerStore } from './stickers.js';

const store = new StickerStore(db, env.DATA_DIR);
const [cmd, ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));
const args = rest.filter((a) => !a.startsWith('--'));

async function main(): Promise<number> {
  switch (cmd) {
    case 'import': {
      if (!args.length) break;
      for (const folder of args) {
        const r = await store.importFolder(folder, flags.has('--default') ? { isDefault: true } : {});
        console.log(`${r.id}: ${r.added} stickers${r.skipped.length ? `, skipped ${r.skipped.length}` : ''}`);
        for (const s of r.skipped) console.log(`  skipped ${s}`);
      }
      return 0;
    }
    case 'list':
      for (const p of store.allPacks(true)) {
        const v = store.packView(p, false);
        console.log(
          `${v.id.padEnd(28)} ${String(v.count).padStart(4)}  ${v.isDefault ? 'default ' : 'optional'}${v.hidden ? ' hidden' : ''}  ${v.title}`,
        );
      }
      return 0;
    case 'set': {
      const [id, what] = args;
      const p = id ? store.pack(id) : undefined;
      if (!p || !['default', 'optional', 'hidden', 'shown'].includes(what ?? '')) break;
      store.upsertPack({
        id: p.id,
        title: p.title,
        ...(what === 'default' || what === 'optional' ? { isDefault: what === 'default' } : { hidden: what === 'hidden' }),
      });
      console.log(`${p.id}: ${what}`);
      return 0;
    }
    case 'remove': {
      const [id] = args;
      if (!id || !store.pack(id)) break;
      store.removePack(id);
      console.log(`${id}: removed`);
      return 0;
    }
  }
  console.log('usage: stickerCli import <folder>... [--default] | list | set <pack> default|optional|hidden|shown | remove <pack>');
  return 2;
}

process.exitCode = await main();
