# Deploying the Hearth server

## 1. The basics

```sh
curl -fsSLO https://raw.githubusercontent.com/modnite/hearth-server/main/compose.yml
docker compose up -d
```

`compose.yml` is the whole deployment. Four services: `init` (runs once: makes LiveKit's key and configuration, finding this machine's public address), `hearth` (the server), `livekit` (voice and video) and `caddy` (HTTPS, only with `--profile tls`). The server makes its own session secret on first start and keeps it in the data volume. Nothing has to be configured to start.

Optional settings go in the shell or a `.env` next to the file: `HEARTH_PORT` (default 8080), `HEARTH_BIND` (`127.0.0.1` behind your own reverse proxy), `PUBLIC_IP` (skip the lookup, for a VPS), `HEARTH_DOMAIN`, `HEARTH_IMAGE`, `LIVEKIT_TAG`. Everything else is in the admin panel, Settings.

Check it: `curl http://localhost:8080/api/server/info`. Then open `/admin`.

## 2. A domain with HTTPS

Browsers only allow camera and microphone on HTTPS, and people expect it. Point a DNS name at the machine, open ports 80 and 443, then:

```sh
HEARTH_DOMAIN=chat.example.com docker compose --profile tls up -d
```

Caddy gets and renews the certificate by itself. It proxies the app and LiveKit's signalling (`/rtc`). Clients are then told to reach calls at `wss://chat.example.com`.

Already have a reverse proxy (nginx, Traefik, Cloudflare Tunnel)? Skip the `tls` profile and proxy to `HEARTH_PORT`. Forward WebSocket upgrades on `/ws`, send `X-Forwarded-Proto` and `X-Forwarded-For`, and also proxy `/rtc` to LiveKit on port 7880.

## 3. Voice and video

LiveKit starts with the stack. Forward `7882/udp` (all media goes through this one port) and `7881/tcp` to the machine, or run `docker compose --profile upnp up -d` to have a router that offers UPnP opened for you (the mappings last an hour and are renewed; `UPNP_PORTS` changes what is opened). A range is still possible: give both `LIVEKIT_UDP_RANGE_START` and `LIVEKIT_UDP_RANGE_END`. Clients are told where to reach it from the address they connected by (`ws://THAT-ADDRESS:7880` over plain HTTP, `wss://THAT-ADDRESS` over HTTPS), so there is nothing to set; set "LiveKit address for clients" in Settings only if media lives somewhere else.

The init step looks up this machine's public address over HTTPS (never STUN). If that fails, or the address changes, set `PUBLIC_IP` and run `docker compose up -d` again; without a public address, calls work on the local network only.

LiveKit runs on the host network, which Docker Desktop (Windows, macOS) does not support: use `docker compose up -d hearth` there, or run LiveKit on a Linux machine and set the two LiveKit addresses in Settings.

No STUN or TURN server is contacted by the server side. If a client sits behind a network that blocks UDP entirely, LiveKit falls back to ICE-over-TCP on `7881`. The Overview page shows whether calls are set up and reachable. Calls between two real clients on this stack are not tested yet.

## 4. Configuration: panel, environment, defaults

Each setting has a default, an environment variable and a place in the panel. A value saved in the panel wins over the environment; "Use the environment value" next to it puts it back. The panel saves to `config.json` in the data folder (readable only by its owner).

| Setting | Environment | Applies |
|---|---|---|
| Server name, welcome note | `HEARTH_NAME`, `HEARTH_MOTD` | at once |
| Who can create an account | `REGISTRATION` (`invite` or `open`) | at once |
| House key | `REGISTRATION_KEY` | at once |
| Backups on/off, space per person, largest file | `BACKUP_STORAGE`, `BACKUP_QUOTA_MB`, `BACKUP_MAX_FILE_MB` | at once |
| Biggest file people can send, in MB (2048) | `MAX_FILE_MB` | restart |
| Built-in browser proxy | `BROWSE_PROXY` (`on`/`off`) | at once |
| Collect crash reports, days to keep them | `CRASH_REPORTS` (`on`/`off`), `CRASH_KEEP_DAYS` | at once |
| Public address | `HEARTH_DOMAIN` | restart |
| LiveKit address, internal address, key, secret | `LIVEKIT_URL`, `LIVEKIT_INTERNAL_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | restart |
| Web push keys and contact | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | restart |

Not editable in the panel, on purpose: `SESSION_SECRET` (made automatically and kept in the data volume, or set it in the environment) and the data folder (`DATA_DIR`).

With the compose file, the **Restart server** button in the panel works (Docker restarts the container when it exits). Outside Docker the button is hidden; restart however you run it.

### Web push keys

```sh
cd server && npm ci && npm run vapid
```

Put the pair in the panel or in `.env`.

## 5. Backing up and moving

All state is in the `hearth_data` volume. To back it up while running:

```sh
docker run --rm -v hearth_hearth_data:/data -v "$PWD":/out alpine tar czf /out/hearth-data.tgz -C /data .
```

(The volume is named `<project>_hearth_data`; `docker volume ls` shows the exact name.) For a perfectly consistent copy, stop the server for the few seconds the copy takes.

To move to another machine: install the same way, stop the server, restore the folder into the new volume, start it.

## 6. Upgrading and pinning

```sh
git pull && docker compose up -d --build
```

Pin what you run: use a release tag (`git checkout v1.0.1`) and set `LIVEKIT_TAG`. Published images, when you want to skip building, are `ghcr.io/modnite/hearth-server:<version>`; set `HEARTH_IMAGE` to use one.

## 7. Security notes

- Change nothing about `SESSION_SECRET` after people are signed in unless you want to sign everyone out.
- The admin panel is the same server: protect `/admin` like the rest (HTTPS, strong administrator passwords, two-step sign-in on administrator accounts).
- Open registration is limited to five new accounts an hour from one address; invite-only is the safer default.
- The built-in browser proxy fetches pages for signed-in people. Switch it off in Settings if you do not want your server doing that.
- The data folder is sensitive: it holds the database, uploads, backups and `config.json`, which contains any secrets you set in the panel (house key, LiveKit and web push keys). It is readable only by its owner; treat backups of it the same way.
- Run the server as the unprivileged `node` user (the image does). The container filesystem is otherwise ordinary; the data volume is the only thing that needs to be writable.

## 8. Troubleshooting

| Symptom | Check |
|---|---|
| Panel says calls "set up, not reachable" | the server cannot reach `LIVEKIT_INTERNAL_URL`; the stack sets it to `http://host.docker.internal:7880`, which needs LiveKit running |
| Clients cannot connect on a LAN | the clients need the machine's address, not `localhost`; use the connect address on the Overview tab |
| A client works over HTTP but not camera or microphone | camera and microphone need HTTPS (see section 2) |
| Lost every administrator password | `docker compose exec hearth node scripts/admin-cli.mjs reset-password <username>` prints a temporary one; `make-admin <username>` promotes an account; `list` shows who exists |
