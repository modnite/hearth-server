import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('./db.js', async () => {
  const Database = (await import('better-sqlite3')).default;
  const fs = await import('node:fs');
  const db = new Database(':memory:');
  const source = fs.readFileSync(new URL('./db.ts', import.meta.url), 'utf8');
  db.exec(source.match(/db\.exec\(`([\s\S]*?)`\);/)![1]!);
  db.exec(source.match(/ALTER TABLE users ADD COLUMN voice_notes_off_at[^']*/)![0]);
  return { db };
});

import { db } from './db.js';
import { isVoiceNote, setVoiceNotes, voiceNoteReaches, voiceNoteRefusal } from './voiceNotes.js';

const NOTE = ['voice-1766000000000.aac', 'audio/aac'] as const;
beforeEach(() => {
  db.exec('DELETE FROM room_members; DELETE FROM rooms; DELETE FROM users;');
  for (const u of ['Ann', 'Bob', 'Cat']) db.prepare("INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES (?, ?, ?, '', 1)").run(u, u, u);
  for (const [room, kind, people] of [['d', 'dm', ['Ann', 'Bob']], ['g', 'group', ['Ann', 'Bob', 'Cat']]] as const) {
    db.prepare('INSERT INTO rooms (id, kind, name, created_at) VALUES (?, ?, ?, 1)').run(room, kind, room);
    for (const p of people) db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, 1)').run(room, p);
  }
});

it('knows a recording from a sound file', () => {
  expect(isVoiceNote(...NOTE)).toBe(true);
  expect(isVoiceNote('voice-1.wav', 'application/octet-stream')).toBe(true);
  expect(isVoiceNote('song.flac', 'audio/flac')).toBe(false);
  expect(isVoiceNote('voice-lesson.mp3', 'audio/mpeg')).toBe(false);
  expect(isVoiceNote('voice-1.mp4', 'video/mp4')).toBe(false);
});

it('refuses both ways in a direct chat, and only voice notes', () => {
  expect(voiceNoteRefusal('d', 'Ann', ...NOTE)).toBeNull();
  setVoiceNotes('Bob', false, 50);
  expect(voiceNoteRefusal('d', 'Ann', ...NOTE)).toBe('Bob has voice notes turned off.');
  expect(voiceNoteRefusal('d', 'Bob', ...NOTE)).toBe('You have voice notes turned off.');
  expect(voiceNoteRefusal('d', 'Ann', 'song.flac', 'audio/flac')).toBeNull();
  setVoiceNotes('Bob', true, 60);
  expect(voiceNoteRefusal('d', 'Ann', ...NOTE)).toBeNull();
});

it('lets a group have them, without a push to who has them off', () => {
  setVoiceNotes('Bob', false, 50);
  expect(voiceNoteRefusal('g', 'Ann', ...NOTE)).toBeNull();
  expect(voiceNoteRefusal('g', 'Bob', ...NOTE)).toBe('You have voice notes turned off.');
  const files = [{ filename: NOTE[0], mime: NOTE[1] }];
  expect(voiceNoteReaches('Bob', '', files)).toBe(false);
  expect(voiceNoteReaches('Bob', 'listen', files)).toBe(true);
  expect(voiceNoteReaches('Bob', '', [])).toBe(true);
  expect(voiceNoteReaches('Cat', '', files)).toBe(true);
});

it('keeps the first moment when switched off twice', () => {
  setVoiceNotes('Bob', false, 50);
  setVoiceNotes('Bob', false, 90);
  expect(db.prepare("SELECT voice_notes_off_at AS at FROM users WHERE id = 'Bob'").get()).toEqual({ at: 50 });
});
