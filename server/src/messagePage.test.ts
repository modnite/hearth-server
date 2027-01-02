import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./db.js', async () => {
  const Database = (await import('better-sqlite3')).default;
  const fs = await import('node:fs');
  const db = new Database(':memory:');
  const source = fs.readFileSync(new URL('./db.ts', import.meta.url), 'utf8');
  db.exec(source.match(/db\.exec\(`([\s\S]*?)`\);/)![1]!);
  return { db };
});

import { db } from './db.js';
import { readPage, type PageAt } from './messagePage.js';

beforeEach(() => {
  db.exec("DELETE FROM messages; DELETE FROM rooms; DELETE FROM users; INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES ('ann', 'ann', 'Ann', 'x', 1)");
  for (const r of ['r1', 'r2']) db.prepare("INSERT INTO rooms (id, kind, created_at) VALUES (?, 'dm', 1)").run(r);
  for (let i = 1; i <= 100; i++) db.prepare("INSERT INTO messages (id, room_id, user_id, body, created_at) VALUES (?, 'r1', 'ann', 'hi', ?)").run(`m${i}`, i);
});

const page = (at: PageAt, limit = 10, cleared = 0): [number, number, boolean, boolean] => {
  const p = readPage('r1', cleared, at, limit);
  return [p.rows[0]!.created_at, p.rows.at(-1)!.created_at, p.older, p.newer];
};

describe('a page of a chat', () => {
  it('is the newest one when nothing is asked for', () => expect(page({})).toEqual([91, 100, true, false]));
  it('goes back', () => {
    expect(page({ before: 91 })).toEqual([81, 90, true, true]);
    expect(page({ before: 11 })).toEqual([1, 10, false, true]);
    expect(page({ before: 101 })).toEqual([91, 100, true, false]);
  });
  it('goes forward', () => {
    expect(page({ after: 50 })).toEqual([51, 60, true, true]);
    expect(page({ after: 90 })).toEqual([91, 100, true, false]);
    expect(page({ after: 0.5 })).toEqual([1, 10, false, true]);
  });
  it('sits around a message', () => {
    expect(page({ around: 50 })).toEqual([46, 55, true, true]);
    expect(page({ around: 2 })).toEqual([1, 7, false, true]);
    expect(page({ around: 100 })).toEqual([96, 100, true, false]);
  });
  it('never reaches past where this person deleted the chat', () => {
    expect(page({ before: 45 }, 10, 40)).toEqual([41, 44, false, true]);
    expect(page({ after: 1 }, 10, 40)).toEqual([41, 50, false, true]);
  });
  it('is empty past either end', () => {
    expect(readPage('r1', 0, { after: 100 }, 10).rows).toEqual([]);
    expect(readPage('r1', 0, { before: 1 }, 10).rows).toEqual([]);
    expect(readPage('r2', 0, {}, 10)).toEqual({ rows: [], older: false, newer: false });
  });
});
