import { describe, expect, it } from 'vitest';
import { autoAwayStatus, isActivelyPresent } from './presence.js';

describe('isActivelyPresent', () => {
  it('is false with no connections at all', () => {
    expect(isActivelyPresent([])).toBe(false);
  });

  it('is false when every connection is a backgrounded tab', () => {
    // The regression: these sockets are open, so the old check called the user
    // "online" and never pushed.
    expect(isActivelyPresent([{ visible: false }])).toBe(false);
    expect(isActivelyPresent([{ visible: false }, { visible: false }])).toBe(false);
  });

  it('is true when one tab is on screen', () => {
    expect(isActivelyPresent([{ visible: true }])).toBe(true);
  });

  it('is true when any one of several tabs is on screen', () => {
    expect(isActivelyPresent([{ visible: false }, { visible: true }, { visible: false }])).toBe(true);
  });

  it('does not depend on the order of the connections', () => {
    expect(isActivelyPresent([{ visible: true }, { visible: false }])).toBe(true);
    expect(isActivelyPresent([{ visible: false }, { visible: true }])).toBe(true);
  });
});

describe('autoAwayStatus', () => {
  it('moves an Available person to Away once every device is idle', () => {
    expect(autoAwayStatus('online', 'online', [true])).toBe('away');
    expect(autoAwayStatus('online', 'online', [true, true])).toBe('away');
  });

  it('keeps them Available while any one device is in use', () => {
    expect(autoAwayStatus('online', 'online', [true, false])).toBe(null);
    expect(autoAwayStatus('online', 'online', [false])).toBe(null);
  });

  it('brings them back to Available as soon as a device is used again', () => {
    expect(autoAwayStatus('online', 'away', [false])).toBe('online');
    expect(autoAwayStatus('online', 'away', [true, false])).toBe('online');
  });

  it('never touches a status that was set by hand', () => {
    for (const preset of ['busy', 'invisible', 'away']) {
      expect(autoAwayStatus(preset, preset, [true])).toBe(null);
      expect(autoAwayStatus(preset, preset, [false])).toBe(null);
    }
  });

  it('leaves someone with no devices connected alone', () => {
    expect(autoAwayStatus('online', 'offline', [])).toBe(null);
    expect(autoAwayStatus('online', 'online', [])).toBe(null);
  });
});
