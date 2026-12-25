/**
 * Nudges, with no limit on how many or how fast. Every one counts, but the chat gets at most one frame per sender every FRAME_MS: the first goes out
 * at once, and what comes in before the next frame is due goes out together, with how many it stands for in `count`. An autoclicker (or a script) then
 * costs everyone in the chat a steady 20 small frames a second at most, however hard it goes.
 */
export const FRAME_MS = 50;

interface Pending {
  count: number;
  timer: ReturnType<typeof setTimeout> | null;
}

export class NudgeRelay {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly deliver: (userId: string, roomId: string, count: number) => void) {}

  add(userId: string, roomId: string): void {
    const key = `${userId}:${roomId}`;
    const waiting = this.pending.get(key);
    if (waiting) {
      waiting.count += 1;
      return;
    }
    const p: Pending = { count: 0, timer: null };
    this.pending.set(key, p);
    const due = () => {
      if (p.count === 0) {
        this.pending.delete(key);
        return;
      }
      const count = p.count;
      p.count = 0;
      p.timer = setTimeout(due, FRAME_MS);
      p.timer.unref?.();
      this.deliver(userId, roomId, count);
    };
    p.timer = setTimeout(due, FRAME_MS);
    p.timer.unref?.();
    this.deliver(userId, roomId, 1);
  }
}

/** This many in one go, with no pause of RUN_PAUSE_MS between two of them, is a run. */
export const RUN_LENGTH = 69;
export const RUN_PAUSE_MS = 3000;

/** Counts each person's nudges in one go, over all their chats. */
export class NudgeRuns {
  private readonly runs = new Map<string, { count: number; at: number }>();

  /** True on the nudge that completes a run; the next one starts a new run. */
  add(userId: string, now: number = Date.now()): boolean {
    const last = this.runs.get(userId);
    const count = last && now - last.at < RUN_PAUSE_MS ? last.count + 1 : 1;
    if (count >= RUN_LENGTH) {
      this.runs.delete(userId);
      return true;
    }
    this.runs.set(userId, { count, at: now });
    return false;
  }
}

/** The surprise for a run of nudges is meant for one username and says one thing, both from the server's settings. Off unless both are set. */
export function surpriseFor(username: string | undefined, setting: { user: string; text: string }): string | null {
  const user = setting.user.trim().toLowerCase();
  const text = setting.text.trim().slice(0, 300);
  return user && text && username?.toLowerCase() === user ? text : null;
}
