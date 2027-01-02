# Changelog

## 1.14.0 (2 Jan 2027)
- Apps can ask for any stretch of a chat: the messages before one, after one or around one. The answer says whether there are older and newer ones. Older apps keep working as they did.

## 1.13.1 (27 Dec 2026)
- The icon is the dark one everywhere, in light mode too, and the butterfly sits in the middle of it.
- In the light theme the Hearth picture in the admin panel has a day sky, so it blends in.
- The admin panel has the colours of the new icon, in light and dark.

## 1.13.0 (26 Dec 2026)
- Sign-ins have no time limit, on any app, and those that exist now lose theirs. They end by signing out, a changed password or removing the device. A browser itself forgets a sign-in after 400 days without a visit.
- Fixed: a person with the desktop app or a web page open got no notifications in their browsers, because apps that never say whether they are on screen counted as being on it.

## 1.12.0 (26 Dec 2026)
- Calls are encrypted in every chat: each call gets its own key, which this server can't read. As long as someone in a chat uses an app that doesn't know this yet, its calls stay as they were, so nobody ends up in a silent call. `CALL_ENCRYPTION=always` shuts older apps out instead, with a line saying why. See `docs/API.md`.

## 1.11.0 (25 Dec 2026)
- The others in a chat can see that someone is sending a file, photo, video or voice note, or recording one: the new `sending` frame on the real-time channel.
- The admin panel's icon has Hearth's sky behind the butterfly instead of white, and turns dark in dark mode.
- The butterfly sits in the middle of its icon.

## 1.10.0 (25 Dec 2026)
- The admin panel has the new Hearth icon, the butterfly.
- Voice notes can be switched off per account: `PATCH /api/auth/me` with `voiceNotes: false`. The user object says since when, as `voiceNotesOffSince` (null while they are on), so the other apps can tell.
- Who has them off can't send any, and nobody can send one to them in a direct chat, older apps included: the upload is refused with a line the apps show. In a group a voice note still goes to the others, and who has them off gets no push for it. Sound files are not affected.

## 1.9.0 (25 Dec 2026)
- Files up to 2 GB (`MAX_FILE_MB`): apps send big ones in pieces of 8 MB, so a proxy that limits one request (Cloudflare: 100 MB) no longer limits the file, and a dropped connection costs one piece. See `docs/API.md`. The old upload works as before, for apps that don't know the new one.
- A file is refused when the disk would be left with less than 2 GB.

## 1.8.1 (25 Dec 2026)
- Running a command-line tool beside the server no longer marks everyone offline.

## 1.8.0 (25 Dec 2026)
- Nudges are no longer limited: every one counts, however fast they come. A chat gets at most one `nudge` frame per sender every 50 ms, and its new `count` says how many nudges it stands for, so an autoclicker can't flood the others. The phone notification stays at one a minute.
- A nudge only goes to a chat you are in, and not to somebody you blocked or who blocked you.
- `NUDGE_SURPRISE_USER` and `NUDGE_SURPRISE_TEXT`: 69 nudges in one go (no pause of 3 seconds) by that account sends the text to the device it nudges from, as `nudge.surprise`. Off unless both are set.

## 1.7.1 (24 Dec 2026)
- Every mention of the Android app's first name is now Hearth Live Messenger, in the code, the API document and this list. Crash reports from Android are signed `android`; reports from older apps, and those already kept, are counted under the same name.

## 1.7.0 (23 Dec 2026)
- The admin panel is redrawn with the parts of the Hearth apps: the sky band, white cards, glossy pill buttons, framed picture tiles whose frame shows a person's status, square status marks, switches and pill tabs, in Selawik. The colours are the apps' own palette.
- Light, Dark, Black or the same as the device, picked under your name at the top right, where Sign out is now.
- People, sticker packs and crashes open with a click anywhere on their row. On a phone they are one line each, like the contact list.
- The menu shows how many people, unused invites and open crashes there are whichever page opens first.
- `GET /api/admin/users` gives each person's `status` (somebody who appears offline is `offline`).
- `scripts/admin-shots.mjs` draws the screenshots in the README from the real panel with made-up people.

## 1.6.0 (22 Dec 2026)
- Muting a chat works on the server: `POST /api/rooms/:id/mute { until }` (milliseconds, `-1` until I turn it off, `null` to unmute). Rooms carry `mutedUntil`, `null` once a mute has run out.
- How much of a chat reaches me: `POST /api/rooms/:id/notify { level }` with `all`, `mentions` or `none`. Rooms carry `notifyLevel`.
- Both are per person, reach that person's other devices as `room.updated`, and hold back pushes for messages and nudges. With `mentions`, a message pushes when it names you (an encrypted one can't be read by the server, so it always does) and nudges still come through. Calls always ring, and unread counts keep counting.
- Handing a group to another member works: `POST /api/rooms/:id/owner { userId }`, for the person who made the group (or any member, for a group from before that was recorded).

## 1.5.1 (21 Dec 2026)
- GIF search on the open web hands out small previews (200 px animated WebP, made once on the server, signed addresses) instead of the original files, so a page of results is a few megabytes at most rather than a hundred.

## 1.5.0 (21 Dec 2026)
- Pinned history, per person: closing a chat's pinned banner (`POST /api/rooms/:id/pin-history { messageId }`) stores that pin, so the banner stays closed on every device. Rooms carry `pinsClosed` (ids). `GET /api/rooms/:id/pin-history` lists the closed pins, newest first; `DELETE /api/rooms/:id/pin-history/:messageId` empties one entry, `DELETE /api/rooms/:id/pin-history` a whole chat, `DELETE /api/pin-history` every chat. Emptied entries keep their banner closed; pinning the message again opens it for everyone. Changes reach the person's other devices as `{ "t": "pinHistory", "roomId", "closed" }` (`roomId` null after emptying every chat).

## 1.4.0 (20 Dec 2026)
- Automatic Away: apps report `presence.idle` when nobody has used the device for over 20 minutes, and again when someone does. When all of a person's connected devices are idle and their chosen status is Available, they show as Away, and they go back to Available the moment any device is used. Busy, Away and Appear offline chosen by hand are never changed automatically; choosing Available by hand turns the automatic switching back on.

## 1.3.2 (20 Dec 2026)
- Calls: when the last person presses Leave, the server looks at the media room again every 1.5 s (up to 4 times) instead of only after 20 s, so the other side stops seeing a finished call within a couple of seconds. Apps send `call.leave` before they disconnect from LiveKit, which is why the first look still found them there. A dropped connection still gets the full 20 s to come back.

## 1.3.1 (19 Dec 2026)
- Mirrors copy sticker pictures too (not their thumbnails, which are made again on demand), so a mirror that takes over shows every pack.

## 1.3.0 (19 Dec 2026)
- Stickers on the server: packs are stored and served here (converted to WebP of at most 512 px, animation kept, thumbnails made on demand), and each account keeps its installed packs, their order, favourites, recently sent and its own stickers, synced to every device with a `stickers.changed` frame. Sending a sticker posts an ordinary `sticker-<id>.webp` attachment, so existing apps show it. See docs/API.md, section 9b.
- Administrators add packs through `/api/admin/stickers/*` or `node dist/stickerCli.js import <folder>` in the container.
- A push for a sticker says "sent a sticker".
- Imports are hardened: every picture is decoded and re-encoded by the server, SVG is refused over HTTP, sizes, frames and pixels are capped, folders with links are refused, uploads are rate limited, and admin calls must come from the panel's own origin.
- Signal sticker packs can be followed by reference (`/api/stickers/me/signal/*`); the art stays on Signal's servers.
- GIF and sticker search goes through the server (`/api/gifs/*`), so no app needs a key: with a Klipy key set in the panel it uses Klipy, otherwise the stack's own SearXNG (a new internal `searxng` service in compose.yml, reachable only by the Hearth server).

## 1.2.5 (19 Dec 2026)
- Backups kept on the server: an upload measures the person's backup folder once instead of rescanning it for every 64 KB chunk. Hearth Live Messenger now keeps each picture and file of a backup as its own file here, and the per-chunk rescan made those uploads crawl and blocked the server while it ran.

## 1.2.4 (15 Dec 2026)
- Real-time channel: the server answers an app-level `{"t":"ping"}` with `{"t":"pong"}`. .NET apps never see protocol pings, so a quiet Hearth Live Messenger dropped its channel every 75 s and showed "Reconnecting to the server..."; they now ping and see the reply.

## 1.2.3 (15 Dec 2026)
- Presence: a new account starts offline instead of online, so a contact who has never signed in no longer shows as available.
- Presence: everyone is marked offline when the server starts, so people who were connected when the server crashed or was killed do not stay online. Connecting restores each person's chosen status as before.

## 1.2.2 (15 Dec 2026)
- Calls: a dropped WebSocket no longer takes a device out of a call while its media is still connected. The seat is kept for 20 s and then for as long as LiveKit holds the device, so a Wi-Fi blip, a sleeping laptop or a server update does not drop people from the call list or end the call under them.
- Calls: the health check seats any member LiveKit holds in the call's media room that the list lost, and `call.state` from a member's device seats it again. Apps that never send `call.join`, and calls after a server restart, stay correct.
- Calls: the seat watchdog never releases a device LiveKit still holds; a device with no socket that LiveKit has also lost is released after 15 s instead of 45 s.
- Calls: `call.end` (end for everyone) also closes the LiveKit room, so an app that missed the frame is disconnected instead of staying alone in a call that no longer exists.
- Calls: a ringing call is no longer ended by the health check before anyone has joined it.

## 1.2.1 (1 Nov 2026)
- A mirror of a server that has no admin flags (an older Hearth main server) makes its oldest account an administrator after copying, so the panel can still be used.
- The mirror code takes what it needs from the server around it through one small file, so the same code runs on servers without the admin panel.

## 1.2.0 (1 Nov 2026)
- Mirrors: any number of other servers keep a live copy (database and files) and take over by themselves when the main server stops answering, then hand back by themselves when it returns. The Mirrors page links a mirror with a one-time code. A mirror can be made the main server for good. See docs/MIRRORS.md.
- `GET /api/server/info` carries `cluster` (round, whether this server is serving, the addresses of the group) so apps can move between servers; `POST /api/auth/portable` and `POST /api/auth/adopt` carry a sign-in to another server of the group.
- Calls use one UDP port (7882) by default, so a router needs one forward instead of a range.
- Opt-in UPnP: `docker compose --profile upnp up -d` opens the call ports on a router that offers it.

## 1.1.1 (30 Oct 2026)
- Admin panel: a secret that is not set shows "Not set" and a Set button, a secret that is set shows "Set" with Replace and Clear, a pending clear shows "Will be cleared" with Undo. Editing always ends with Cancel. Before, an unset secret was a bare text box.

## 1.1.0 (30 Oct 2026)
- Crash reports: `POST /api/crash-reports` (any client, signed in or not, 30 per hour per address), a Crashes page in the admin panel, grouping by signature, mark fixed, notes, copy, delete, automatic pruning, settings `CRASH_REPORTS` and `CRASH_KEEP_DAYS`.
- `features.crashReports` in `GET /api/server/info`.
- Panel: phone cards left-align their first cell.

## 1.0.1 (30 Oct 2026)
- Admin panel: even grids on desktop, tables become cards on phones, nothing cut off, a dismiss button on the setup list, a long welcome note wraps.
- The image published to ghcr carries this panel.

## 1.0.0 (30 Oct 2026)
- Standalone server with an admin panel, a configuration layer (panel, then environment, then default) and API documentation.
- Group chats: add and remove people, rename, hand over when the maker leaves.
- One-file stack: `init`, `hearth`, `livekit` and optional `caddy`. The server makes its own session secret.
- LiveKit pinned to v1.13.11.
- Image published to `ghcr.io/modnite/hearth-server` on version tags.
