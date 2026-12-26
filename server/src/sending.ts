/** What someone can be busy sending. An app that meets a word it doesn't know shows it as a file. */
const KINDS = ['recording', 'voice', 'photo', 'gif', 'video', 'sound', 'file'];

/** The word an app sent, or null when it is done (or gave up). */
export function sendingKind(what: unknown): string | null {
  if (typeof what !== 'string' || !what) return null;
  return KINDS.includes(what) ? what : 'file';
}

/**
 * Who is sending what, per connection. An app says it again every few seconds while it lasts; this only remembers
 * it so the others can be told it's over when the connection goes away in the middle.
 */
export class SendingNotes<C extends object> {
  private open = new Map<C, Set<string>>();

  set(conn: C, roomId: string, what: string | null): void {
    const rooms = this.open.get(conn) ?? new Set<string>();
    if (what) rooms.add(roomId);
    else rooms.delete(roomId);
    if (rooms.size) this.open.set(conn, rooms);
    else this.open.delete(conn);
  }

  /** The connection is gone: the chats that still show it. */
  gone(conn: C): string[] {
    const rooms = [...(this.open.get(conn) ?? [])];
    this.open.delete(conn);
    return rooms;
  }
}
