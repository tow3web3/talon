# Hosting talon on a server

A live bot has to run day and night, and the website can only read a bot whose API has an
`https` address. This guide puts both in place on one small server: the bot in a container,
and [Caddy](https://caddyserver.com) in front of it to provide `https`.

Rehearse on your own computer first (`npm run live` without `LIVE_SEND`). Move to a server
once the rehearsal looks right, and arm real sending there.

## What you need

- **A Linux server** you alone control. The smallest size is enough: the bot uses about
  150 MB of memory. The commands below assume Ubuntu.
- **A name for the API**, for example `api.example.com`, with a DNS `A` record pointing to
  the server's address. Caddy needs it to get the certificate.
- **Ports 80 and 443 open** to the internet, and 22 for you.
- **Your settings and key**: `bot/.env` and `bot/keys/talon.json` from your computer.

## Set it up

On the server:

```sh
curl -fsSL https://get.docker.com | sh          # installs Docker
git clone https://github.com/tow3web3/talon.git
```

From your computer, copy the settings and the wallet key (replace `user@server`):

```sh
ssh user@server 'mkdir -p -m 700 talon/bot/keys'
scp bot/.env user@server:talon/bot/.env
scp bot/keys/talon.json user@server:talon/bot/keys/talon.json
```

If the bot already traded on your computer, copy its books as well, so it carries on where
it stopped: `scp -r bot/data user@server:talon/bot/`. Then stop the bot on your computer.
Two bots on one wallet would trade against each other's books.

Back on the server:

```sh
cd talon
chmod 600 bot/.env bot/keys/talon.json
API_DOMAIN=api.example.com deploy/up.sh
```

The first start builds the image and takes a few minutes. Then check it:

```sh
curl -s https://api.example.com/api/state | head -c 300
docker compose -f deploy/docker-compose.yml logs -f bot
```

The log starts with the same lines as on your computer: the token, the wallet, who collects
the creator fees, the limits, and whether this is a rehearsal or live.

## Point the website at it

In [`web/config.js`](../web/config.js) set `apiUrl` to `https://api.example.com`, together
with `contract` and `wallet`, and deploy the site again. The board then shows the real bot
instead of the built-in demo. The API's own address also serves the complete site.

## Arm it

The server runs whatever `bot/.env` says. Without `LIVE_SEND=1` it rehearses: nothing is
signed or sent. To go live, add the line on the server and start again:

```sh
echo 'LIVE_SEND=1' >> bot/.env
deploy/up.sh
```

Keep `MAX_ORDER_SOL` and `MAX_DAILY_BUY_SOL` small until you have watched a first buy, a
first sell and a first fee collection on a block explorer.

## Day to day

| To | Run, from the `talon` folder |
| --- | --- |
| Read the log | `docker compose -f deploy/docker-compose.yml logs -f bot` |
| Stop every transaction at once | `touch bot/data/STOP` (and `rm bot/data/STOP` to resume) |
| Change a setting | edit `bot/.env`, then `deploy/up.sh` |
| Update to the latest code | `git pull && deploy/up.sh` |
| Restart the bot | `docker compose -f deploy/docker-compose.yml restart bot` |
| Shut everything down | `docker compose -f deploy/docker-compose.yml down` |

The bot saves its books before it stops and resumes from them when it starts. After a crash
or a reboot of the server it comes back by itself. If it ever halts on a transaction whose
outcome it could not establish, it stays halted until you restart it: look at the wallet on
a block explorer first.

## What protects the key

- The key and the settings are never copied into the image. They are handed to the
  container when it starts, the key read-only.
- The container runs as the user who owns those files, with every extra privilege dropped.
- Only Caddy is reachable from outside, and the API behind it has no endpoint that changes
  anything.
- None of this protects against someone with root on the server: they can read the key.
  Use a server only you can log in to, and keep in the wallet only what the bot needs.

## What has been tested

The repository's tests build this setup and start it on every change, in simulation mode,
then read the API and the live stream through Caddy over `https`. They use the name
`localhost`, for which Caddy signs its own certificate. Getting a certificate for a real
name is Caddy's standard behaviour and is not part of the tests.

## Several tokens

The same setup runs the bot for several tokens from one wallet: set `MODE=service` in
`bot/.env`. [service.md](service.md) explains what changes.

## Without Docker

Nothing here is required. The bot is one process: `npm ci && npm run live` in `bot/`, kept
alive by whatever you already use, behind any reverse proxy that gives port 8787 an `https`
address and does not buffer `/api/stream`.
