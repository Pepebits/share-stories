# Deployment

Meta does not accept file uploads. It fetches story media over HTTP from a URL
you serve, which means this process must be reachable from the public internet
on HTTPS. That single requirement shapes everything below.

```
   Telegram ──▶ bridge ──▶ media server :8080 ──▶ tunnel or reverse proxy ──▶ Meta
                                                        (public HTTPS)
```

The media server hands out single-use, 256-bit URLs that are revoked the moment
Meta has fetched them. It still must never face the internet directly: put a
Cloudflare tunnel or your own proxy in front, and keep the port itself private.

---

## Requirements

| | |
|---|---|
| Node.js | **26+** — SQLite is built in, so there is no native module to compile |
| Instagram | Business or Creator account + a Meta app — see [INSTAGRAM_SETUP.md](INSTAGRAM_SETUP.md) |
| Telegram | `api_id` / `api_hash` from [my.telegram.org](https://my.telegram.org/apps), and the account's phone |
| Public HTTPS | A Cloudflare tunnel, or any reverse proxy with a real certificate |

---

## Local, for trying it out

A quick tunnel needs no Cloudflare account. Its hostname changes on every
restart, which is fine for testing and useless for production.

**1. Install and configure**

```bash
pnpm install
install -m 600 .env.example .env   # owner-only: it will hold your tokens; fill it in
pnpm run build
```

**2. Authenticate with Telegram — once, by hand**

```bash
pnpm run login
```

Telegram sends a code to your other devices; the 2FA password is asked for
separately and echoes as asterisks. This needs a real terminal: with no TTY it
refuses immediately rather than hanging. The session lands in
`data/telegram-session.txt` and the bridge reads it from there. Nothing to copy.

**3. Find out what to monitor**

```bash
pnpm run inspect
```

Lists the peers with active stories and how to address them. A peer can be
named by a username (`@channel` or `channel`), by numeric id (private channels
have nothing else), or by display name with an explicit `title:Some Name` entry.
Each form matches only its own field, and display names are unsafe for peers you
don't control, since anyone can pick any display name. Put the answer in
`TELEGRAM_MONITORED_PEERS`.

**4. Open a tunnel**

```bash
cloudflared tunnel --url http://localhost:8080
```

Copy the `https://….trycloudflare.com` line into `PUBLIC_BASE_URL`.

> If you already run a named tunnel on this machine, pass
> `--config /dev/null` (or an empty file). Otherwise cloudflared inherits
> `~/.cloudflared/config.yml`, registers against *that* tunnel, and the quick
> hostname resolves to whatever catch-all rule the config ends with — usually a
> flat 404 that looks like a broken tunnel.

**5. Run it**

```bash
pnpm start
```

---

## How the public URL reaches the bridge

The bridge never discovers its own hostname. You tell it, through one variable:

```bash
PUBLIC_BASE_URL=https://stories.example.com
```

That is the address it stamps into the URLs it hands Meta, so it must be the
address **Meta** resolves — the proxy or tunnel in front, never the container's
own port. Startup refuses a loopback or private address rather than letting
every publish fail with an opaque container `ERROR`.

Two ways to provide it, both supported by the same compose file:

| | Command | When |
|---|---|---|
| Cloudflare tunnel | `docker compose --profile tunnel up -d` | No public IP, no certificate to manage |
| Your own proxy | `docker compose up -d` | You already run Caddy, nginx or Traefik |

### With your own reverse proxy

The bridge publishes `8080` on **loopback only** by default, so a proxy on the
same host can reach it and the internet cannot. Adjust with `BRIDGE_PORT`, or
`BRIDGE_BIND` if the proxy lives elsewhere.

Caddy needs two lines:

```caddyfile
stories.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

nginx, equivalently:

```nginx
server {
    server_name stories.example.com;
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
    }
}
```

Then set `PUBLIC_BASE_URL=https://stories.example.com` and start with plain
`docker compose up -d` — the tunnel container stays out of it.

> **Do not expose port 8080 itself.** It serves story media at unauthenticated
> URLs. They are single-use and revoked as soon as Meta fetches them, but the
> port belongs behind TLS either way.

If your proxy runs in Docker too, drop the `ports:` block and put both on the
same network instead; the proxy then reaches the bridge as `bridge:8080`.

### Health endpoint

`GET /health` returns `200 ok` while Telegram is connected, `503` once the
session drops, and discloses nothing else. Use it for proxy health checks; the
container already uses it for its own `HEALTHCHECK`.

## Production with the Cloudflare tunnel

Two containers: the bridge, and a **named** tunnel whose hostname survives
restarts.

**1. Create the tunnel**

In the Cloudflare dashboard: **Zero Trust → Networks → Tunnels → Create a
tunnel**, pick **Cloudflared**, and copy the token it shows.

Then add a **public hostname** to that tunnel:

| Field | Value |
|---|---|
| Subdomain | e.g. `stories` |
| Domain | your domain |
| Service | `http://bridge:8080` |

`bridge` is the compose service name — the containers share a network, so the
tunnel resolves it by name.

**2. Configure**

```bash
install -m 600 .env.example .env   # Instagram + Telegram credentials
```

Add the two values compose needs:

```bash
PUBLIC_BASE_URL=https://stories.example.com
CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoi...
```

**3. Authenticate before the first start**

The login prompt cannot work inside a detached container. Run `pnpm run login`
on any machine with Node — it writes `data/telegram-session.txt` — and drop that
file into `./data`, which is mounted into the container. Keep it mode `0600`
and owned by uid `1000`, the container's user.

**4. Start**

```bash
docker compose --profile tunnel up -d --build
docker compose logs -f bridge
```

With this profile the bridge does not need its port on the host at all — the
tunnel reaches it over the internal network as `bridge:8080`.

### Notes on the compose file

- **Port 8080 is published to loopback only** (`127.0.0.1:8080`), so a proxy on
  the same host can reach it and the internet cannot. Change it with
  `BRIDGE_PORT` / `BRIDGE_BIND`, or delete the block when using the tunnel.
- `MEDIA_SERVER_HOST` is forced to `0.0.0.0`: the default loopback bind is
  unreachable from a different container.
- The container runs **read-only**, as a non-root user, with all capabilities
  dropped. Only the mounted `./data` is writable.
- `./data` is a bind mount and holds the Telegram session, the rotating
  Instagram token and the dedupe database. **Back it up.** Losing it means
  re-authenticating and re-posting every story still active.

---

## Publishing the image

Tagging a release builds and pushes to GitHub Container Registry, and to Docker
Hub when that is configured (below):

```bash
git tag v1.0.0
git push --tags
```

`.github/workflows/publish.yml` runs `pnpm run verify` first, checks the tag
matches the `version` in `package.json`, and only then publishes
`ghcr.io/<owner>/share-stories` as `1.0.0`, `1.0` and `latest`. Every image
ships with an SBOM and signed provenance attached.

> **It builds for amd64 and arm64.** An image built only on an Apple Silicon
> machine will not start on an x86 server, and the failure — `exec format
> error` — says nothing useful. The arm64 half is emulated on an x64 runner, so
> the job takes a while.

### Pulling it

Both registries are public, so no login is needed:

```bash
docker pull pepebits/share-stories:3.0.1            # Docker Hub
docker pull ghcr.io/pepebits/share-stories:3.0.1    # GitHub Container Registry
```

The image contains no credentials — `.env` and `data/` are excluded by
`.dockerignore`. If you publish your own fork, note that a ghcr.io package
starts out private regardless of the repository, and is made public under
**Packages → share-stories → Package settings → Change visibility**.

Then point compose at the published image instead of building — replace both
lines, since `image:` currently names the local build:

```yaml
services:
  bridge:
    # build: .                                   ← remove
    image: ghcr.io/pepebits/share-stories:3.0.1  # was: share-stories
```

Pin the exact version rather than `latest`, so an update is something you do on
purpose.

### Also publishing to Docker Hub

Optional, and off unless you configure it. After the images are pushed, the
workflow posts the release — version, notes from the tag message, image name
and links — to a Telegram chat as a
[rich message](https://core.telegram.org/bots/api#rich-messages). The message
is built by the shared
[Pepebits/release-announce](https://github.com/Pepebits/release-announce)
workflow, which `publish.yml` calls at `v1` (its compatible releases), passing
it only the Telegram secrets; its README lists every
input. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`), add
it to your channel as an administrator allowed to post messages (or to a group
as a member), and add two secrets — either as **organization secrets** shared
with this repository (**Organization settings → Secrets and variables →
Actions**), so every Pepebits project announces through the same bot, or as
repository secrets (**Settings → Secrets and variables → Actions**). A
repository secret wins over an organization one of the same name.

| Secret | Value |
|---|---|
| `TELEGRAM_BOT_TOKEN` | The token @BotFather gives you |
| `TELEGRAM_CHAT_ID` | `@channelname` for a public channel, otherwise the numeric id (`-100…` for channels and supergroups) |

To find a numeric id, post something in the chat and open
`https://api.telegram.org/bot<token>/getUpdates` in a browser on your own
machine; the id is under `chat.id`. Without both secrets nothing is sent and
the release is unaffected; a failed announcement is a warning, never a failed
release. **Actions → Announce release → Run workflow** previews the message
for an existing tag, and with `TELEGRAM_TEST_CHAT_ID` set can send it to a test
chat first.

### Publishing by hand

```bash
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  -t ghcr.io/pepebits/share-stories:latest \
  --push .
```

`docker build` alone produces a single-architecture image; `buildx` with
`--platform` is what makes it portable.

---

## Production without Docker (systemd)

`share-stories.service` is included and already hardened: dedicated user,
`ProtectSystem=strict`, `ProtectHome=yes`, `NoNewPrivileges`. The unit only
grants write access to `/opt/share-stories/data`, so that directory has to
exist before the first start.

```bash
sudo useradd -r -s /bin/false share-stories
sudo mkdir -p /opt/share-stories/data
sudo cp -r dist node_modules package.json /opt/share-stories/
sudo install -m 600 .env /opt/share-stories/.env
sudo cp data/telegram-session.txt /opt/share-stories/data/
sudo chown -R share-stories:share-stories /opt/share-stories
sudo chmod 700 /opt/share-stories/data
sudo cp share-stories.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now share-stories
```

You still need a public HTTPS origin in front of `MEDIA_SERVER_PORT` — either
cloudflared as a service, or nginx/Caddy terminating TLS.

---

## Operating it

**Logs.** Everything goes to stdout (`docker compose logs`, `journalctl -u
share-stories`). Only the log has the detail, so look there first.

**Alerts.** Two conditions are also reported to the Telegram account's Saved
Messages, since nobody watches a log: `ALERT_AFTER_FAILURES` publishes failing
in a row (default 3; `0` turns it off), with one more message when a story goes
through again, and an Instagram token under 7 days from expiry that keeps
failing to refresh. Each fires once per incident, not every cycle.

**Backups.** `./data` is the only stateful thing. Both credential files are
mode `0600`.

**Updating.**

```bash
git pull
docker compose up -d --build      # or: pnpm install && pnpm run build && restart
```

Running the published image instead: bump the version in the compose file, then
`docker compose pull && docker compose up -d`. The database schema and the
token file are migrated on startup, so `./data` needs nothing done to it.

**Quota.** 100 publishes per rolling 24h, and stories count. The bridge checks
before each publish and pauses when exhausted rather than failing the story.
`INSTAGRAM_QUOTA_RESERVE` holds some back for posting by hand.

## When it stops working

| Symptom | Cause |
|---|---|
| Container ends `ERROR` on every publish | `PUBLIC_BASE_URL` is not reachable from the internet. Fetch it from another network to check. |
| `Instagram credentials rejected` at startup | Token expired or revoked — see [INSTAGRAM_SETUP.md](INSTAGRAM_SETUP.md). |
| Startup fails with "Telegram session is missing or revoked" | The session was never authenticated, `./data` is not mounted, or it was revoked from **Settings → Devices**. Run `pnpm run login` again. |
| Nothing is bridged, no errors | `TELEGRAM_MONITORED_PEERS` matches nothing. Run `pnpm run inspect`. |
| A story never appears and the log says "the author disabled forwarding" | It was posted to Telegram without allowing screenshots and forwarding. Those are not republished, and no alert is sent. Post it again with both allowed or, for your own stories, set `TELEGRAM_OWN_PROTECTED_STORIES=true` and recreate the container. |
| A story was never published and never retried | It failed five times and was written off — the log says so. Stories interrupted by a crash are recovered at startup, so they do not get stuck. |
