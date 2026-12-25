import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

// Presence is held in memory, so the database must not claim anyone is online
// before they connect: not after a crash, and not for a brand-new account.
describe('presence when the server starts', () => {
  it('marks everyone offline, whatever the last run left behind', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hearth-presence-'));
    process.env.DATA_DIR = dir;
    // A database as a crashed server (or the old sign-up) left it.
    const before = new Database(path.join(dir, 'hearth.db'));
    const source = fs.readFileSync(new URL('./db.ts', import.meta.url), 'utf8');
    before.exec(source.match(/db\.exec\(`([\s\S]*?)`\);/)![1]!);
    const add = before.prepare("INSERT INTO users (id, username, display_name, password_hash, status, status_preset, created_at) VALUES (?, ?, ?, 'x', ?, ?, 1)");
    add.run('never', 'never', 'Never signed in', 'online', 'online');
    add.run('crashed', 'crashed', 'Was online', 'busy', 'busy');
    add.run('gone', 'gone', 'Signed out', 'offline', 'away');
    before.close();

    const { db, everyoneOffline } = await import('./db.js');
    // A command-line tool that opens the database next to a running server leaves presence alone.
    expect(db.prepare("SELECT count(*) AS n FROM users WHERE status = 'offline'").get()).toEqual({ n: 1 });
    // The server itself does this when it starts.
    everyoneOffline();
    const rows = db.prepare('SELECT id, status, status_preset FROM users ORDER BY id').all();
    expect(rows).toEqual([
      { id: 'crashed', status: 'offline', status_preset: 'busy' },
      { id: 'gone', status: 'offline', status_preset: 'away' },
      { id: 'never', status: 'offline', status_preset: 'online' },
    ]);
  });

  it('creates new accounts offline', () => {
    for (const file of ['routes.ts', 'admin.ts', 'index.ts']) {
      const source = fs.readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      for (const insert of source.match(/INSERT INTO users[\s\S]*?VALUES \([^)]*\)/g) ?? []) {
        expect(insert, file).not.toContain("'online'");
      }
    }
  });
});
