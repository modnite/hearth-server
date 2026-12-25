/**
 * Voice notes can be switched off per account. Somebody who has them off can't send any, and nobody can send one to them in a direct chat.
 * In a group the note goes to the others; the apps of whoever has them off show a line instead of a player, and no push goes out to them.
 */
import { db, type UserRow } from './db.js';

/** Recorded in one of the apps: all of them name a recording voice-<time>.<type>, in encrypted chats too. Sound files are not voice notes. */
export const isVoiceNote = (filename: string, mime: string): boolean => /^voice-[0-9]+\.[a-z0-9]+$/i.test(filename) && !/^(image|video|text)\//i.test(mime);

const userById = (id: string): UserRow | undefined => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
const off = (u: UserRow | undefined): boolean => Boolean(u?.voice_notes_off_at);

/** On, or off from this moment. Saying "off" twice keeps the first moment. */
export function setVoiceNotes(userId: string, on: boolean, at: number): void {
  if (on) db.prepare('UPDATE users SET voice_notes_off_at = 0 WHERE id = ?').run(userId);
  else db.prepare('UPDATE users SET voice_notes_off_at = ? WHERE id = ? AND voice_notes_off_at = 0').run(at, userId);
}

/** Why this file may not be sent here, in words the apps show as they are; null when it may. */
export function voiceNoteRefusal(roomId: string, sender: string, filename: string, mime: string): string | null {
  if (!isVoiceNote(filename, mime)) return null;
  if (off(userById(sender))) return 'You have voice notes turned off.';
  const room = db.prepare('SELECT kind FROM rooms WHERE id = ?').get(roomId) as { kind: string } | undefined;
  if (room?.kind !== 'dm') return null;
  const others = db.prepare('SELECT u.* FROM users u JOIN room_members m ON m.user_id = u.id WHERE m.room_id = ? AND u.id != ?').all(roomId, sender) as UserRow[];
  const who = others.find(off);
  return who ? `${who.display_name} has voice notes turned off.` : null;
}

/** Whether this person is told about a message: not when all it has is a voice note and they have those off. */
export function voiceNoteReaches(userId: string, body: string, files: { filename: string; mime: string }[]): boolean {
  return Boolean(body) || !files.length || !files.every((f) => isVoiceNote(f.filename, f.mime)) || !off(userById(userId));
}
