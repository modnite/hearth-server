# Building a client for the Hearth server

Hearth is a server. Hearth Live Messenger (Windows, Linux and Android) and the Hearth web app are two clients of it. Everything a client does goes through the HTTP API and one WebSocket described here, so you can write another: a desktop app, a terminal client, a bot, a bridge.

This guide covers what a client needs to know. The server's exact route list is always at `GET /api/admin/routes` (administrators, or the **For client builders** tab of the admin panel), and the source in `server/src/routes.ts` is the reference for request and response shapes.

## 1. Find out what you are talking to

`GET /api/server/info` needs no sign-in:

```json
{
  "software": "hearth-server",
  "version": "1.1.0",
  "apiVersion": 1,
  "name": "Hearth",
  "motd": "",
  "registration": "invite",
  "houseKey": false,
  "setupNeeded": false,
  "features": { "calls": true, "push": false, "backups": true, "browser": true, "twoStep": true, "friends": true, "crashReports": true },
  "limits": { "backupQuotaMb": 4096, "backupMaxFileMb": 1024 }
}
```

- Check `software` and `apiVersion`. `apiVersion` only goes up when something a client depends on changes in a way it must notice. Additive changes (new routes, new fields) do not bump it, so ignore fields you do not know.
- Use `features` to hide what the server cannot do (no calls without LiveKit, no backups if the owner switched them off).
- `registration` is `open` or `invite`. `houseKey` says whether a shared passphrase works in place of an invite code.
- `setupNeeded` is true on a brand-new server: the operator has to open `/admin` first.

Serve your own client from anywhere. The API sends no CORS headers: a browser client must be served from the same origin (put it behind the same reverse proxy) or you add a proxy rule. Native clients are not affected.

## 2. Sign in

Sessions are an opaque cookie named `hearth_session`. Native clients keep it themselves and send it back as a `Cookie` header.

| Call | Body | Result |
|---|---|---|
| `POST /api/auth/register` | `{ "invite": "code or house key", "username", "displayName"?, "password" }` (password 8+ characters) | `{ "user": {...} }` and a session cookie. With `registration: "open"` the code may be left out. |
| `POST /api/auth/login` | `{ "username", "password", "code"? }` | `{ "user": {...} }` and a session cookie. `401` with `needs2fa: true` means ask for the authenticator code and send it as `code`. `403` means the administrator switched the account off. `429` has `retry-after`. |
| `GET /api/auth/me` | | `{ "user": {...}, "admin": false }` |
| `POST /api/auth/logout` | | ends the session |
| `POST /api/auth/remember` / `remember-login` / `forget` | | "remember this device" tokens for clients that do not want to keep the cookie |
| `POST /api/auth/change-password`, `/api/auth/username` | | rename and password change (no reuse of an old password) |
| `GET/POST /api/auth/2fa/...` | | authenticator-app two-step sign-in |

The user object:

```json
{ "id": "…", "username": "ann", "displayName": "Ann", "avatarColor": "#7c6cff", "avatar": "/api/avatars/…" , "wallpaper": null, "status": "online", "statusMessage": "", "voiceNotesOffSince": null }
```

`voiceNotesOffSince` is the moment (milliseconds) this person switched voice notes off, or null while they are on. Switch your own with `PATCH /api/auth/me` `{ "voiceNotes": false }`. A voice note is a file named `voice-<digits>.<type>`. Uploading one is refused with 403 when you have them off, or when the other person in a direct chat does; the `error` is a line to show. In a group it is accepted, and a client should not play one to a user who has them off if it is newer than that moment. A server that does not send the field cannot do this.

An account is addressed by `id` everywhere. Usernames can change.

## 3. People, friends, blocks

`GET /api/users/lookup?q=…` finds a person by exact username or friend code. `GET /api/contacts` lists contacts and pending requests; `POST /api/contacts` sends a request; `POST /api/contacts/:id/accept`; `DELETE /api/contacts/:id` removes or rejects. `GET/POST /api/friend-code` shows or rotates your friend code. `GET/POST /api/blocks`, `DELETE /api/blocks/:id`. People can only see and message people they are connected to.

## 4. Chats, messages, files

- `GET /api/rooms` lists your chats (direct messages and groups) with unread counts and `archived`.
- `POST /api/rooms` `{ "name", "topic"?, "memberIds": [], "encrypted"? }` makes a group. `POST /api/users/:id/dm` opens or returns a direct chat.
- Group management:
  - `PATCH /api/rooms/:id` `{ "name"?, "topic"? }` renames a group. Any member can. Direct chats cannot be renamed.
  - `POST /api/rooms/:id/members` `{ "userIds": [] }` adds people. Any member can add their own contacts. The answer lists `added` and `skipped`.
  - `DELETE /api/rooms/:id/members/:userId` removes someone. Only the person who made the group can.
  - `POST /api/rooms/:id/leave` leaves. If the maker leaves, the group passes to whoever has been in it longest. An empty group is deleted.
  - `POST` and `DELETE /api/rooms/:id/avatar` set and remove the group picture.
  - Each change sends `room.updated` to members, `room.removed` to the person removed, and a `room.event` line with a plain-text description.
- `GET /api/rooms/:id/messages?before=<ms>&limit=<n ≤ 200>` returns `{ "messages": [...] }`, oldest first. Page back with `before` set to the oldest `createdAt` you have.
- `POST /api/rooms/:id/messages` `{ "body", "replyTo"? }` (up to 16000 characters) returns `{ "message": {...} }`.
- `PATCH` and `DELETE /api/messages/:id`, `POST /api/messages/:id/reactions`, `/pin`, `/forward`.
- Pinned history (per person): `GET`, `POST { messageId }` (close the banner) and `DELETE /api/rooms/:id/pin-history[/:messageId]`; `DELETE /api/pin-history` empties every chat's. Rooms carry `pinsClosed`.
- `POST /api/rooms/:id/read` marks read. `POST /api/rooms/:id/archive` `{ "archived": true }` archives for you only (no notifications, unread count kept). `POST /api/rooms/:id/delete` deletes a chat for you only: it leaves your list and its messages up to now are hidden from you (rooms carry `clearedAt`); a new message brings it back.
- `POST /api/rooms/:id/attachments` is a `multipart/form-data` upload (one file, up to 200 MB) that creates a message with the file; `GET /api/attachments/:id` downloads and supports `Range`.
- Bigger files (up to `limits.maxFileMb` of `/api/server/info`) go in pieces, so a proxy's limit on one request does not matter: `POST /api/rooms/:id/uploads` with `{ filename, mime, size, body?, encrypted?, envelope? }` answers `{ id, chunk }`; `PUT /api/uploads/:id?offset=N` takes the bytes from N on as `application/octet-stream`, best `chunk` at a time, and answers `{ received }`; `POST /api/uploads/:id/finish` creates the message and answers like the upload above. After a lost answer, `GET /api/uploads/:id` says how much arrived; a piece at the wrong place gets 409, and finishing twice gives the same message. `DELETE` cancels. An upload left alone for a day is thrown away. Files for an encrypted chat stay at 200 MB. 404 on the first call means an older server: use the upload above.
- `GET /api/search?q=…` searches the messages you can see.

Chats can be end-to-end encrypted (`encrypted: true`). The server then only stores ciphertext and the public device keys and key wraps (`/api/e2ee/*`); the cryptography is entirely the client's job.

## 5. The real-time channel

`GET /ws` upgrades to a WebSocket. Send the session cookie in the upgrade request. Add `?device=<id>` (up to 64 characters) to name this device; it keeps several devices of one person apart in calls.

Frames are JSON objects with a type in `t`.

**You send**

| Frame | Meaning |
|---|---|
| `{ "t": "subscribe", "roomId" }` | get live events for a chat (the server replies `subscribed`) |
| `{ "t": "typing", "roomId", "typing": true }` | typing indicator |
| `{ "t": "sending", "roomId", "what": "photo" }` | you are sending something: `recording` (a voice note being recorded), `voice`, `photo`, `gif`, `video`, `sound` or `file`. Repeat it every 5 seconds while it lasts, and send `"what": null` when it is done, cancelled or failed |
| `{ "t": "nudge", "roomId" }` | a nudge; send as many as you like |
| `{ "t": "presence.set", "status": "online\|away\|busy\|invisible", "statusMessage" }` | your status |
| `{ "t": "presence.visibility", "visible": false }` | whether this device is on screen (the server only sends push notifications when no device is) |
| `{ "t": "presence.idle", "idle": true }` | nobody has used this device for over 20 minutes (`false` once they do again). When every connected device is idle, someone whose chosen status is Available shows as Away, and goes back to Available as soon as one is used. Busy, Away and Appear offline chosen by hand are never changed. |
| `{ "t": "ping" }` | app-level keepalive; the server answers `{ "t": "pong" }` (for clients whose WebSocket library hides protocol pings) |
| `call.start`, `call.join`, `call.leave`, `call.accept`, `call.decline`, `call.end` with `roomId`, and `call.state` | call signalling (section 6) |

**You receive** (the ones listed here; ignore types you do not know)

`message`, `message.updated`, `message.deleted`, `pins`, `pinHistory`, `read`, `typing`, `sending`, `nudge`, `presence`, `room.updated`, `room.removed`, `room.event`, `contacts.changed`, `nudge.surprise`, `call.ring.stop`, `call.accepted`, `call.declined`, `call.end`, `pong`, and call state frames.

`sending` carries `roomId`, `userId` and `what` (null when it is over, also when the sender's connection drops). Show an unknown `what` as a file, and drop the notice after 15 seconds without a repeat.

`nudge` carries `roomId`, `userId` and `count`: a sender's nudges come in at most one frame every 50 ms, and `count` is how many the frame stands for (1 when it is missing). `nudge.surprise` carries a plain `text` to show large to the person who has just sent 69 nudges in one go; it only comes when the server has one set.

The server pings; reply to pings (any WebSocket library does) or it drops you. If your library hides protocol pings from you, send `ping` every 25 seconds and treat a channel with no frame for 75 seconds as dead. After a drop, reconnect with back-off and re-fetch what you missed with `GET /api/rooms/:id/messages`. A person counts as offline about 20 seconds after their last socket closes.

## 6. Calls

Calls use LiveKit. `features.calls` says whether the server has it.

1. Signal over the WebSocket: `call.start` rings the other members; `call.join`, `call.accept`, `call.decline`, `call.leave`, `call.end`.
2. Get media access with `POST /api/rooms/:id/call/token` `{ "device"? }`. The answer is `{ "url", "token", "room" }`: connect any LiveKit client SDK to `url` with `token`.
3. Report your mic and camera state with `call.state` so others see it. Send it on every change and every 10 s while in the call: a `call.state` from a member's device also seats that device in the call again if its seat was lost.

### Encrypted calls

Every call gets its own random 32-byte key, whether the chat is encrypted or not. The first device in makes it and wraps it to the devices of the chat's members; the server only stores the wraps. Media is sealed with LiveKit's end-to-end encryption (GCM, default key settings), and the key given to LiveKit is the standard base64 text of the 32 bytes.

- Connect the WebSocket with `/ws?device=…&callKeys=1`, and ask for the token with `{ "device", "callKeys": 1, "keyDevice", "publicKey" }`: the id and X25519 public key (base64) of this device's encryption key, the same as in `/api/e2ee/device`.
- The token's answer has `encryption`:
  - `{ "mode": "none" }`: not encrypted. `{ "mode": "chat" }`: the media key made from the chat's group key.
  - `{ "mode": "call", "keyId": null }`: make a key and claim it.
  - `{ "mode": "call", "keyId", "wrap" }`: open the wrap. When it is null, ask `GET /api/rooms/:id/call/key?keyDevice=` every 500 ms until it is there.
- `GET /api/rooms/:id/call/devices` lists who to wrap for: `{ "devices": [{ "id", "publicKey" }] }`.
- `POST /api/rooms/:id/call/key` `{ "keyDevice", "keyId", "wraps": [{ "device", "eph", "n", "ct" }] }` claims the key, or adds wraps to it. The answer `{ "keyId", "wrap" }` is the key that counts: the first claim wins.
- The frame `call.key.want` `{ roomId, keyId, device, publicKey }` asks whoever is in the call to wrap the key for one more device and post it.
- A wrap is made as for the group key, with the HKDF info `hearth:callwrap:<roomId>`. `keyId` is the hex of the first 6 bytes of the key's SHA-256.
- An app that doesn't send `callKeys` gets a 403 with a line to show when the call has its own key.

How a call is encrypted is decided when it starts and stays until it ends. `CALL_ENCRYPTION` sets the rule: `auto` (the default) gives a call its own key when every app its members used in the last 14 days can do it, and else does what older apps do; `always`; `off`.

Rules that keep calls up:

- Use the same `device` for the token as for `/ws?device=`. The server matches the LiveKit identity (`userId:device`) to the socket to know who is in the call; a different name makes the device look absent from the media room.
- A dropped WebSocket is not a hang-up. The device keeps its seat for 20 s, and after that for as long as LiveKit still holds its identity. Anyone LiveKit holds in the call's media room is seated by the server's health check (every 10 s), even if it never sent `call.join`.
- A seat is released when its device has no socket and LiveKit has not had it for 15 s (45 s while it still has a socket and may be connecting). A call ends when its last seat goes and the media room is empty, or at once with `call.end`, which also closes the media room so every client is disconnected.
- After LiveKit could not resume a connection, join again (a fresh token is fine; the identity is the same). Treat a disconnect for a duplicate identity as "this device joined elsewhere" and do not rejoin, or two copies will keep replacing each other.

## 7. Notifications for apps that are not running

- **Web push:** `GET /api/push/key`, then `POST /api/push/subscribe` and `/unsubscribe`. Needs VAPID keys on the server (`features.push`).
- **Native long-poll (no Google services):** `POST /api/native/notifications/register`, then `GET /api/native/notifications/events` as a long poll, and `POST …/ack`. This is how Hearth Live Messenger delivers calls and messages without FCM.

## 8. Backups kept on the server

If `features.backups` is true, a client may store sealed backup files for the signed-in person. The server cannot read them; the client encrypts first.

| Call | |
|---|---|
| `GET /api/backup/files` | `{ "files": [{ "name", "size", "modifiedAt" }], "quota": { "used", "limit", "maxFile" } }` |
| `PUT /api/backup/files/:name` | the file as the raw body, `Content-Type: application/octet-stream`. `413` too large, `507` out of space. Names match `^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$`. |
| `GET /api/backup/files/:name` | download |
| `DELETE /api/backup/files/:name` | delete |
| `GET /api/backup/key` | the person's backup key (so a new device can open their backups after signing in) |

A good client offers this next to other places (a folder, WebDAV, S3, FTP, SFTP) and, on a fresh install, offers to restore from it right after the first sign-in. Hearth Live Messenger does exactly that.

## 9. Crash reports

If `features.crashReports` is true, a client may send its crashes. No sign-in is needed (a crash can happen before one), but a signed-in session is attached to the report so the administrator sees who it came from.

`POST /api/crash-reports`

```json
{
  "source": "android",
  "kind": "crash",
  "appVersion": "1.1.0",
  "platform": "Android 15 (API 35)",
  "device": "Samsung SM-S911B",
  "message": "java.lang.IllegalStateException: Room not found",
  "stack": "java.lang.IllegalStateException: Room not found\n\tat ...",
  "at": 1793399387947,
  "context": { "thread": "main" }
}
```

- `source` (a short name such as `android` or `web`) and `message` are required. `kind` is `crash`, `error` or `anr`.
- Limits: message 2000 characters, stack 24000, context 4000 as JSON (left out if larger). The answer is `{ "ok": true, "id": "..." }`.
- `400` says what is wrong, `403` means the server does not collect reports (drop the report), `429` has `retry-after` (keep it and try later).
- Reports with the same exception type, message shape and top three stack frames form one group. Numbers and file positions do not count, so a rebuild keeps the group.

Administrators read them under `GET /api/admin/crashes?status=open|resolved|all`, `GET /api/admin/crashes/:signature`, and change them with `POST /api/admin/crashes/:signature/resolve` `{ "resolved": true, "note"? }` and `DELETE /api/admin/crashes/:signature`.

## 9b. Stickers

Sticker packs live on the server, and so does each person's picker: installed packs and their order, favourites, recently sent and their own stickers. Every device of an account shows the same thing.

- `GET /api/stickers/me` is the whole picker in one answer: `{ rev, packs: [pack with stickers], favourites: [sticker], recents: [sticker], mine: [sticker] }`. Default packs are installed for everyone until they remove them.
- A sticker is `{ id, packId, mine, emoji, keywords, width, height, animated, url, thumb }`. `url` is the WebP (animated stays animated, at most 512 px); `thumb` is a 160 px version for grids (`?size=` 96, 160 or 256). Both need the session and are cached for good, since a sticker never changes.
- `GET /api/stickers/packs` lists every pack on offer with `installed`; `GET /api/stickers/packs/:id` adds its stickers. A pack is `{ id, title, author, licence, source, animated, count, cover, isDefault }`. Show `author` and `licence` somewhere the person can find them: the free packs need the credit.
- `PUT` / `DELETE /api/stickers/me/packs/:id` add and remove a pack; `PUT /api/stickers/me/order` with `{ "packs": [ids] }` puts those first.
- `PUT` / `DELETE /api/stickers/me/favourites/:id`.
- `POST /api/stickers/me/mine` (multipart `file`, optional `emoji`) keeps a picture as the person's own sticker (2 MB, 300 per person) and favourites it. `DELETE /api/stickers/me/mine/:id` removes it.
- Sending: `POST /api/rooms/:id/stickers` with `{ "stickerId", "replyTo"? }` posts a message with one attachment named `sticker-<stickerId>.webp`, which every client already shows as a sticker, and moves it to the top of Recent. An encrypted chat answers `409`: there the app fetches the sticker, seals and uploads it as `sticker-<stickerId>.webp` like any file, then calls `POST /api/stickers/me/recents/:id`.
- Every change answers `{ rev }` and sends `{ "t": "stickers.changed", "rev" }` to all of the person's devices; fetch `/api/stickers/me` again when `rev` is newer than yours.

Administrators manage packs with `GET /api/admin/stickers/packs`, `POST /api/admin/stickers/packs` (`{ id, title, author, licence, source, isDefault, hidden, position }`, creates or updates), `POST /api/admin/stickers/packs/:id/stickers` (multipart `file`, `emoji`, `keywords`), `DELETE /api/admin/stickers/packs/:id/stickers/:sid` and `DELETE /api/admin/stickers/packs/:id`. Whole folders are imported where the server runs: `node dist/stickerCli.js import <folder>... [--default]`, with a `pack.json` (`{ id, title, author, licence, source, default, stickers: [{ file, emoji, keywords }] }`) beside the pictures; `list`, `set <pack> default|optional|hidden|shown` and `remove <pack>` do the rest.

## 9c. GIF and sticker search

Apps never hold a key. `GET /api/gifs/status` answers `{ enabled, provider, placeholder }`: `provider` is `klipy` when an administrator set a Klipy key (then the search box must read `placeholder`, "Search KLIPY"), `web` when it falls back to the stack's own SearXNG, `none` when both are off.

- `GET /api/gifs/search?q=&kind=gif|sticker&page=&locale=` and `GET /api/gifs/trending?kind=&page=` answer `{ items: [{ id, title, preview: { url, width, height }, full: { url, width, height, mime } }], page, hasNext }`. Only https pictures. 503 when search is off, 429 past 90 a minute, 502 when the provider does not answer. Answers are cached for ten minutes.
- Apps load `preview` for the grid and send `full` as an ordinary attachment.

## 10. Errors

Errors are JSON, `{ "error": "plain words a person can read" }`, with a fitting status: `400` bad input, `401` not signed in, `403` not allowed, `404`, `409` conflict, `413`, `429` slow down (`retry-after` in seconds), `507` out of space. Show the message as it is.

## 11. Administrators

`/api/admin/*` is the administrator API behind the admin panel (`GET /admin`). It needs a session of an account with `admin: true` and refuses requests whose `Origin` is another site. A client does not need it, but a management tool can use it.

## 12. Be a good citizen

- Send your own `User-Agent`.
- Keep one WebSocket per device, not one per chat.
- Back off when you get `429` or `5xx`.
- Do not store the password. Keep the session cookie in the platform's secure storage.
