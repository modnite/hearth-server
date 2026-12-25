import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FRAME_MS, NudgeRelay, NudgeRuns, RUN_LENGTH, RUN_PAUSE_MS, surpriseFor } from './nudges.js';

describe('nudge relay', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('sends a single nudge at once', () => {
    const out: number[] = [];
    new NudgeRelay((_u, _r, n) => out.push(n)).add('a', 'r');
    expect(out).toEqual([1]);
    vi.advanceTimersByTime(1000);
    expect(out).toEqual([1]);
  });

  it('counts every nudge of a flood in at most 20 frames a second', () => {
    const out: number[] = [];
    const relay = new NudgeRelay((_u, _r, n) => out.push(n));
    for (let ms = 0; ms < 10_000; ms++) {
      for (let i = 0; i < 5; i++) relay.add('a', 'r');
      vi.advanceTimersByTime(1);
    }
    vi.advanceTimersByTime(FRAME_MS * 2);
    expect(out.reduce((a, b) => a + b, 0)).toBe(50_000);
    expect(out.length).toBeLessThanOrEqual(10_000 / FRAME_MS + 2);
  });

  it('keeps people and chats apart', () => {
    const out: string[] = [];
    const relay = new NudgeRelay((u, r, n) => out.push(`${u}${r}${n}`));
    relay.add('a', '1');
    relay.add('b', '1');
    relay.add('a', '2');
    expect(out).toEqual(['a11', 'b11', 'a21']);
  });
});

describe('nudge runs', () => {
  it('completes on the last nudge of a run, and again a run later', () => {
    const runs = new NudgeRuns();
    const hits: number[] = [];
    for (let i = 1; i <= RUN_LENGTH * 2; i++) if (runs.add('a', i * 100)) hits.push(i);
    expect(hits).toEqual([RUN_LENGTH, RUN_LENGTH * 2]);
  });

  it('starts over after a pause', () => {
    const runs = new NudgeRuns();
    for (let i = 1; i < RUN_LENGTH; i++) expect(runs.add('a', i)).toBe(false);
    expect(runs.add('a', RUN_LENGTH + RUN_PAUSE_MS)).toBe(false);
  });
});

describe('surprise', () => {
  it('is for the one username, and off without settings', () => {
    expect(surpriseFor('Someone', { user: 'someone', text: 'Hey' })).toBe('Hey');
    expect(surpriseFor('other', { user: 'someone', text: 'Hey' })).toBeNull();
    expect(surpriseFor('', { user: '', text: 'Hey' })).toBeNull();
    expect(surpriseFor('someone', { user: 'someone', text: '' })).toBeNull();
  });
});
