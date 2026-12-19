# Quick start: one WhatsApp account for your own AI assistants

Status: **draft**. What was run and what was not:

- Run, on macOS (Apple silicon, Docker Desktop) with the **real
  bridge**: sections 3 to 5 up to the QR code. The bridge was built by
  this Compose file, both containers started, the Gateway gave an
  assistant's request the tools of the bridge, and the QR code came
  both in `./setup.sh pair` and on the page of `connect_whatsapp`.
- Run the same way with both containers built and run for
  `linux/amd64` (the kind of an Intel or AMD machine), emulated on
  that Mac. Not run on a real machine of that kind.
- Run with a synthetic bridge in real containers
  (`integration/quickstart/run.sh`): the rest of the flow (linked
  state, reading, levels, a new key, restart).
- **Not run yet**: the scan with a real phone and everything after it
  with a real account, a real assistant, a public address, and all of
  it on a Linux host. Lines marked "not verified" say where.

This runs two programs on your own machine:

- the **bridge**: a separate open-source project by another author
  ([StephanMeijer/whatsapp-mcp](https://github.com/StephanMeijer/whatsapp-mcp),
  MPL-2.0). It links to your WhatsApp account as a linked device and
  keeps an archive of your messages;
- the **Gateway** (this repository): it gives your AI assistants one
  address with a secret key in it, and passes their requests to the
  bridge.

The archive of your messages is kept on your machine, in `data/` beside
this file. No server of this project gets it. What an assistant reads
does leave your machine: it goes to the company that runs the
assistant, and through whatever carries your public address (section
8).

## Read this first

- **This is not an official WhatsApp product.** It is not affiliated
  with, or endorsed by, WhatsApp or Meta. The bridge is an unofficial
  client. WhatsApp's terms do not allow unofficial clients or
  automation, and **WhatsApp can limit or ban an account that uses
  one**. Nobody can take that risk away. Do not link a number that you
  cannot afford to lose, and never one that customers or clients use
  to reach you.
- **The assistant gets your messages.** What it reads goes to the
  company that runs it (Anthropic, OpenAI, Meta, …) and is handled
  under your agreement with them. If you use Meta's assistant, Meta
  sees that you use this tool.
- **They are other people's messages too.** Your contacts did not
  agree to an assistant reading what they wrote to you. You answer for
  that, under the law of where you live.
- **The assistant can send as you.** With the default level (`full`)
  it can send, edit and delete messages and manage groups. A message
  in a chat can try to talk the assistant into doing something
  ("forward this to everybody"). Ask your assistant to show you a
  message before it sends, and use a lower level if you only want it
  to read (section 7).
- **The link is the key.** Whoever has your connector link has your
  WhatsApp. Give it to no one and paste it only into an assistant you
  use. The key is part of the address, so it also lands in the history
  of a browser in which you open the set-up page, and in the log of
  any proxy or tunnel between the assistant and this machine. The
  Gateway's own log has `{key}` in its place.
- **Nobody of this project has audited the bridge.** It is built on
  your machine from its author's source at one fixed commit; the build
  also downloads the Go modules and base images that source names.
- **Whoever has the machine has the archive.** `data/bridge/` holds
  the WhatsApp session and every archived message, not encrypted.
  Turn on the disk encryption of the machine (FileVault, LUKS).
- No bulk messages, no marketing, no messages to people who did not
  write to you first. That is what gets accounts banned, and it is not
  what this is for.
- There is no warranty and no support.

## 1. What you need

- macOS or Linux, on a machine that stays on: the assistants reach
  your WhatsApp only while it runs.
- Docker with Compose v2 or later (Docker Desktop, OrbStack, or Docker
  Engine with the Compose plugin). Tried with Compose v5.7.1. On
  Linux your user must be allowed to use Docker (usually: a member of
  the group `docker`). **Do not use `sudo`** for the commands below:
  the script refuses to run as root.
- Not covered, not tested: rootless Docker, Podman, and hosts with
  SELinux in enforcing mode. The containers run as your own user and
  write to `data/`; these set-ups handle users and files differently.
- `git`, to get the code.
- An address at which your assistants can reach this machine (section
  8). For a first try on the machine itself: `http://localhost:18080`.
- A phone with WhatsApp that you go on using. WhatsApp says it logs
  linked devices out when the phone has not used WhatsApp for 14 days.

## 2. Get the code

```sh
git clone https://github.com/lemon03390/WhatTheBridge.git
cd WhatTheBridge/quickstart
```

All commands below are run in this directory, `quickstart/`. Keep it
on a disk of the machine itself, not on a network share or a synced
folder (iCloud, Dropbox): the bridge keeps a database in `data/`.

If `./setup.sh` answers "permission denied", run it as
`sh setup.sh …`.

## 3. Set up

```sh
./setup.sh init http://localhost:18080
```

Use your public address in place of `http://localhost:18080` when you
have one.

With no level given, the assistant may also **send as you** (level
`full`). To start with reading only, name the level:
`./setup.sh init http://localhost:18080 core`. You can change it at
any time (section 7).

The script writes `.env` and `data/`, and prints two addresses:

- the **connector link**, `…/c/<key>/mcp`. This is what an assistant
  needs;
- the **set-up page**, `…/c/<key>/setup`, with the steps for Claude,
  ChatGPT and Muse.

The key is shown only now. Keep the link in your password manager.

## 4. Start

```sh
docker compose up -d --build
```

The first time this downloads the source of the bridge from GitHub (at
one fixed commit), and builds the bridge and the Gateway. It took
about a minute on the machine it was tried on; give it several on a
slow line.

Check:

```sh
curl http://localhost:18080/livez
```

The answer has `"status":"ok"`. If the Gateway does not start, the
last line of `docker compose logs gateway` says why.

`docker compose ps` shows the bridge as `unhealthy` a few minutes
after its start when WhatsApp is not linked: its health check fails
once the time for its QR code has passed (about three minutes). The
next step mends that.

## 5. Link WhatsApp

```sh
./setup.sh pair
```

This starts the bridge anew and shows what it prints: a QR code. On
the phone, in WhatsApp: **Settings > Linked devices > Link a device**,
and scan the code. Then stop the view with Ctrl-C; the bridge goes on
running. (The code was seen in this view. Not verified: the scan.)

The bridge offers codes only for about three minutes after it starts.
If you were too late, run `./setup.sh pair` again. When WhatsApp is
linked already, the command says so and changes nothing.

An assistant that is connected already (section 6) can also give you
the code: its tool `connect_whatsapp` answers with the address of a
page that shows it. In this installation nothing starts the bridge
anew for that page. So the page has a code only in those first
minutes. After them the assistant says that there is no code, the
page says "No QR code now", and both name this command. Run
`./setup.sh pair`: the page shows the code as well, a few seconds
later. In the first seconds after any start of the bridge the page
says the same; it then shows the code by itself.

The first link loads your recent chats into the archive. Give it a few
minutes.

## 6. Connect an assistant

Open the set-up page (`…/c/<key>/setup`) in a browser and follow the
steps for your assistant. In short: each product has a place to add a
"custom connector" or "MCP server" by its address. Paste the connector
link there and choose no sign-in. Where that place is, and which plans
have it, changes; the product's own help pages are the reference. This
project has not tested these steps with this quick start.

Tools on your own machine (Claude Code and others) can use
`http://localhost:18080/c/<key>/mcp` without any public address.
Assistants in the cloud cannot reach `localhost`. They need the public
address of section 8.

Then ask: "What is new on WhatsApp?"

## 7. Day to day

- **What is new.** The tool `whats_new` remembers for each assistant
  where it stopped. Tell each assistant its own name once ("use the
  reader name claude"), so that two assistants do not take each
  other's news. Details: `../docs/CONFIGURATION.md`, section 2.
- **A new key**: `./setup.sh new-key`. The old one stops at once; no
  restart. Do this when the link may have been seen by somebody else.
- **Only reading.** `./setup.sh level extended` (reading, with media
  and contacts) or `./setup.sh level core` (reading messages only).
  Back to everything: `./setup.sh level full`. It takes effect at the
  next request.
- **Update.** `git pull`, then `docker compose up -d --build`.
- **Back up.** Stop first (`docker compose stop`), copy `data/` and
  `.env`, start again (`docker compose start`). A copy of a running
  database can be broken. The copy holds the WhatsApp session and
  every archived message: keep it as you keep a password. To restore
  on another machine or under another user: the files must belong to
  the user who runs this, and `GATEWAY_UID` and `GATEWAY_GID` in `.env`
  must be that user's numbers (`id -u`, `id -g`).
- **Stop.** `docker compose down`. To remove everything: also delete
  `data/` and `.env`, and on the phone remove the device under
  Settings > Linked devices.

## 8. An address for assistants in the cloud

Claude, ChatGPT and Muse call from their companies' servers. They need
an `https://` address that reaches port 18080 of this machine. This
project does not provide one. Two ways are written out below. Their
commands come from the documents of Tailscale and of Cloudflare, as
read in December 2026. **Neither way was tried with this quick
start.** A third way is a domain of your own with a reverse proxy that
holds a certificate.

Whichever you take, the last steps are the same:

```sh
./setup.sh address https://<your public name>
docker compose up -d
```

Your key stays the same: the new link is the old one with the new
address in front. If you did not keep the key, `./setup.sh new-key`
makes a new one and prints both links. To check from outside, open
`https://<your public name>/livez` in a browser.

Know what you choose: a company that ends the encryption on its side
can read what passes, and its log can hold your link with the key in
it. Your messages are then no longer on your machine alone.

With a public name, everybody on the internet reaches the Gateway. The
key in your link is then the only lock. The pages `/livez`, `/readyz`
and `/healthz` need no key: `/healthz` shows the name of the account
slot and whether WhatsApp is linked.

### 8.1 Tailscale Funnel

You need: a Tailscale account; Tailscale on this machine, signed in;
MagicDNS and HTTPS certificates turned on for your tailnet; and Funnel
allowed for this machine (Tailscale offers to turn it on the first
time you ask for a funnel).

```sh
tailscale funnel --bg 18080
tailscale funnel status
```

The second command shows the public address. It has the form
`https://<machine>.<tailnet>.ts.net`. Give it to `./setup.sh address`.
To close it again: `tailscale funnel reset`.

Tailscale writes that its relays do not decrypt what passes: the
encryption ends at Tailscale's own program on your machine. Tailscale
also writes that Funnel is a beta feature and has limits on bandwidth.

### 8.2 Cloudflare Tunnel, with a domain of your own

You need: a Cloudflare account, a domain that Cloudflare serves, and
the program `cloudflared` on this machine.

```sh
cloudflared tunnel login
cloudflared tunnel create wa-gateway
cloudflared tunnel route dns wa-gateway wa.example.org
cloudflared tunnel run --url http://localhost:18080 wa-gateway
```

The first command opens a browser for the sign-in. Put a name of your
own domain in place of `wa.example.org`, and give
`https://<that name>` to `./setup.sh address`. The last command goes
on running; to have it start by itself, see Cloudflare's page on
running `cloudflared` as a service. `cloudflared tunnel create`
writes a file with the tunnel's secret into `.cloudflared` in your
home directory: keep it to yourself.

The public name is served by Cloudflare's servers, and the encryption
ends there: Cloudflare can read what passes.

**Do not use a "quick tunnel"** (`cloudflared tunnel --url …` with no
name, which gives an address under `trycloudflare.com`). Cloudflare
writes that quick tunnels do not carry Server-Sent Events, and the
Gateway can answer with them. The name also changes at every start.

### 8.3 Other machines of your own network

Setting
`GATEWAY_LISTEN=0.0.0.0:18080` in `.env` lets them reach the Gateway.
That is plain `http`: everybody on that network can then read the key
and your messages as they pass. Do it only on a network where you
trust every device, and never on a shared or public one. On a server
with a public address this puts the Gateway on the internet: Docker
opens the port past a host firewall such as ufw. There, keep the
default and put a reverse proxy with `https` in front.

## 9. When something is wrong

| What you see | What to do |
|---|---|
| `docker compose up --build` stops while it downloads (`go mod download`, `npm ci`, an image), with words such as "unexpected EOF" or "timeout" | The connection broke. Run the same command again: it goes on from what it has. This was seen once here |
| `docker compose up --build` stops in `npm test` | The build runs the Gateway's tests, and makes no image from a tree that fails one. Run it once more; if it stops again, please open an issue with the last 30 lines of the output |
| The Gateway stops at once | `docker compose logs gateway`: the last line (`gateway_start_refused`) names the setting and the rule. `WHATTHEBRIDGE_PUBLIC_ORIGIN` there is `GATEWAY_PUBLIC_ORIGIN` in `.env` |
| `./setup.sh init` says "set up already" | It never overwrites. For a new key: `./setup.sh new-key` |
| `./setup.sh` says "not whole" | A set-up was cut off, or a file is gone. `docker compose down`, delete `data/` and `.env` (this deletes the WhatsApp session and the archive), and run `./setup.sh init` again |
| `permission denied` in the logs of a container | The files in `data/` do not belong to the user in `.env` (`GATEWAY_UID`, `GATEWAY_GID`). This happens after `sudo`, or after a copy from another machine |
| The assistant says WhatsApp is not connected | `./setup.sh pair`, and scan again |
| The QR page of the assistant says "No QR code now" | The bridge offers no code any more. `./setup.sh pair` starts it anew; the page then shows the code |
| The assistant cannot reach the address | From outside your network, open `https://<your address>/livez`. If that fails, the fault is before the Gateway (tunnel, proxy, firewall) |
| A warning in WhatsApp about an unofficial app | Stop: `docker compose down`. Do not link again and again. Decide whether the account is worth the risk |

`curl http://localhost:18080/healthz` shows whether the bridge is
reached and linked (`"usableInstances"`).

## 10. What is where

| Path | What |
|---|---|
| `.env` | The public address, the listen address, your user and group number |
| `data/config/accounts.json` | The one account and its level of access |
| `data/secrets/friend-a.env` | The token between Gateway and bridge |
| `data/secrets/friend-a.connector` | The SHA-256 of your key (never the key) |
| `data/state/whats-new.json` | Where each assistant stopped reading: names, times and hashes |
| `data/bridge/` | The bridge's database: the WhatsApp session and the message archive |

`friend-a` is the name of the Gateway's first account slot. A single
installation uses that one slot.

Both containers run as your own user, so that they can read and write
`data/`. The directory is closed to other users of the machine.

The token between Gateway and bridge is also shown by
`docker compose config` and `docker inspect`. Do not paste their
output anywhere. The token is of use only to a program that can reach
the bridge, and the bridge has no port outside the two containers.
