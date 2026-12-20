/**
 * Whether someone is *in* Hearth, as opposed to merely connected.
 *
 * This distinction is the whole reason push looked broken: a backgrounded tab, or
 * a phone sitting on another app, keeps its websocket open. Treating that as
 * "present" means the server decides there is nothing to notify and stays silent.
 * A notification is worth sending only when nobody has the app on screen.
 */
export interface PresenceState {
  /** Whether this tab is on screen. */
  visible: boolean;
}

export function isActivelyPresent(states: PresenceState[]): boolean {
  for (const state of states) {
    if (state.visible) return true;
  }
  return false;
}

/** How long a device may go without its person touching it before it counts as idle (che: over 20 minutes). */
export const IDLE_AFTER_MS = 20 * 60 * 1000;

/**
 * Automatic away. Clients watch their own input and report `presence.idle` when it has been quiet for
 * IDLE_AFTER_MS, and again when it stops being quiet. Only someone whose chosen status is Available is
 * moved: Busy, Away and Appear offline are set by hand and stay until changed by hand.
 *
 * Returns the status to switch to, or null to leave it alone. A person is away when every connected
 * device is idle; any one device in use makes them available again.
 */
export function autoAwayStatus(preset: string, current: string, devicesIdle: boolean[]): 'online' | 'away' | null {
  if (preset !== 'online') return null;
  if (current === 'offline' || devicesIdle.length === 0) return null;
  const wanted = devicesIdle.every(Boolean) ? 'away' : 'online';
  return wanted === current ? null : wanted;
}
