import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', async () => {
  const Database = (await import('better-sqlite3')).default;
  const fs = await import('node:fs');
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  const source = fs.readFileSync(new URL('./db.ts', import.meta.url), 'utf8');
  db.exec(source.match(/db\.exec\(`([\s\S]*?)`\);/)![1]!);
  let t = 1000;
  return { db, now: () => ++t };
});

import { db } from './db.js';
import { closePin, closedPinIds, pinHistory, pinReopened, purgePins } from './pinHistory.js';

beforeEach(() => {
  db.exec('DELETE FROM pin_history; DELETE FROM messages; DELETE FROM room_members; DELETE FROM rooms; DELETE FROM users;');
  for (const u of ['ann', 'bob'])
    db.prepare("INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES (?, ?, ?, 'x', 1)").run(u, u, u);
  for (const r of ['r1', 'r2']) {
    db.prepare("INSERT INTO rooms (id, kind, created_at) VALUES (?, 'dm', 1)").run(r);
    for (const m of ['a', 'b', 'c'])
      db.prepare("INSERT INTO messages (id, room_id, user_id, body, created_at) VALUES (?, ?, 'ann', 'hi', 1)").run(`${r}${m}`, r);
  }
});

describe('pinned history', () => {
  it('keeps a closed banner closed, per person', () => {
    closePin('r1', 'ann', 'r1a');
    expect(closedPinIds('r1', 'ann')).toEqual(['r1a']);
    expect(closedPinIds('r1', 'bob')).toEqual([]);
    expect(pinHistory('r1', 'ann').map((h) => h.messageId)).toEqual(['r1a']);
  });

  it('lists the most recently closed first', () => {
    closePin('r1', 'ann', 'r1a');
    closePin('r1', 'ann', 'r1b');
    expect(pinHistory('r1', 'ann').map((h) => h.messageId)).toEqual(['r1b', 'r1a']);
  });

  it('empties one entry without opening its banner again', () => {
    closePin('r1', 'ann', 'r1a');
    closePin('r1', 'ann', 'r1b');
    expect(purgePins('ann', 'r1', 'r1a')).toBe(1);
    expect(pinHistory('r1', 'ann').map((h) => h.messageId)).toEqual(['r1b']);
    expect(closedPinIds('r1', 'ann').sort()).toEqual(['r1a', 'r1b']);
  });

  it('empties a chat, or every chat', () => {
    closePin('r1', 'ann', 'r1a');
    closePin('r1', 'ann', 'r1b');
    closePin('r2', 'ann', 'r2a');
    closePin('r2', 'bob', 'r2a');
    expect(purgePins('ann', 'r1')).toBe(2);
    expect(pinHistory('r1', 'ann')).toEqual([]);
    expect(pinHistory('r2', 'ann')).toHaveLength(1);
    expect(purgePins('ann', null)).toBe(1);
    expect(pinHistory('r2', 'ann')).toEqual([]);
    expect(pinHistory('r2', 'bob')).toHaveLength(1);
  });

  it('opens the banner again when the message is pinned anew', () => {
    closePin('r1', 'ann', 'r1a');
    closePin('r1', 'bob', 'r1a');
    purgePins('bob', 'r1', 'r1a');
    pinReopened('r1a');
    expect(closedPinIds('r1', 'ann')).toEqual([]);
    expect(pinHistory('r1', 'ann')).toHaveLength(1);
    expect(pinHistory('r1', 'bob')).toEqual([]);
    closePin('r1', 'bob', 'r1a');
    expect(pinHistory('r1', 'bob')).toHaveLength(1);
  });

  it('forgets entries for deleted messages', () => {
    closePin('r1', 'ann', 'r1a');
    db.prepare('DELETE FROM messages WHERE id = ?').run('r1a');
    expect(pinHistory('r1', 'ann')).toEqual([]);
  });
});
