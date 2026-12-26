import { describe, expect, it } from 'vitest';
import { SendingNotes, sendingKind } from './sending.js';

describe('sending notes', () => {
  it('reads the word an app sent', () => {
    expect(sendingKind('photo')).toBe('photo');
    expect(sendingKind('hologram')).toBe('file');
    for (const none of [null, undefined, '', false, 3]) expect(sendingKind(none)).toBeNull();
  });

  it('knows which chats to clear when a connection goes away', () => {
    const notes = new SendingNotes();
    const [a, b] = [{}, {}];
    notes.set(a, 'one', 'photo');
    notes.set(a, 'two', 'file');
    notes.set(b, 'one', 'video');
    notes.set(a, 'one', null);
    expect(notes.gone(a)).toEqual(['two']);
    expect(notes.gone(a)).toEqual([]);
    expect(notes.gone(b)).toEqual(['one']);
  });
});
