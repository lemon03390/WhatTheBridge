# Quick start: one WhatsApp account for your own AI assistants

This guide is for version 0.8.0.

**What was run**, on 2026-12-24, on macOS (Apple silicon, Docker
Desktop): with the **real bridge**, sections 3 to 5 up to the QR code,
which was shown and not scanned; with a synthetic bridge in real
containers (`integration/quickstart/run.sh`), the rest of the flow;
both images built and started for `linux/amd64`, emulated.

**Reported by a user, not run again by the maintainer**: on 2026-12-21
a user cloned the first public version (not 0.8.0), linked a real
phone, and used it with ChatGPT (Plus plan) and with Muse (Taiwan and
Hong Kong).

**Not tried**: a phone scan or a real assistant with 0.8.0, a public
address (section 8), a Linux host, real Intel or AMD hardware, and the
update of a linked installation.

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
- **The assistant can send as you, if you let it.** By default it is
  read only: nothing is sent or changed (level `core`). With the level `full` it can send,
  edit and delete messages and manage groups. A message in a chat can
  try to talk the assistant into doing something ("forward this to
  everybody"). Raise the level only when you want that, and then ask
  your assistant to show you a message before it sends (section 7).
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
  write to you first. Such use raises the risk of a ban (it is not the
  only cause), and it is not what this is for.
- There is no warranty and no support.

## 1. What you need

- macOS or Linux, on a machine that stays on: the assistants reach
  your WhatsApp only while it runs. Set Docker to start when you log
  in, and do not let the computer sleep.
- Docker with Compose v2 or later (Docker Desktop, OrbStack, or Docker
  Engine with the Compose plugin). Tried with Compose v5.7.1. On
  Linux your user must be allowed to use Docker (usually: a member of
  the group `docker`). **Do not use `sudo`** for the commands below:
  the script refuses to run as root.
- On Linux, install Docker's buildx plugin too
  (`docker-buildx-plugin` in Docker's own packages): the build of the
  bridge uses a BuildKit feature. Not tried on Linux.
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

With no level given, the level is `core`, **read only: nothing is
sent or changed**. To let it also send as you, run
`./setup.sh level full`, at any time (section 7).

If another program already uses port 18080, name another one here:
`./setup.sh init http://localhost:18090`. The Gateway then listens on
that port; use it in place of 18080 below.

The script writes `.env` and `data/`, and prints two addresses:

- the **connector link**, `…/c/<key>/mcp`. This is what an assistant
  needs;
- the **set-up page**, `…/c/<key>/setup`, with the steps for Claude,
  ChatGPT and Muse.

The key is shown only now. Keep the link in your password manager.

`init` runs once. It refuses when this directory is set up already,
and when Docker has containers of this project from another directory
(it names that directory). If Docker is missing or not running, it
writes the files and warns.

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
running. (With 0.8.0 the code was shown in this view and not
scanned.)

The command needs the Gateway of section 4 to be running, and says so
when it is not.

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

Make a link for each assistant, after the public address is set
(section 8):

```sh
./setup.sh link add claude
```

Paste the connector link into that one assistant as a "custom
connector" or "remote MCP server", with **no sign-in**. The set-up page
of the link (`…/c/<key>/setup`, in Traditional Chinese and English)
has steps and buttons. Which plans have custom connectors, and where,
changes; the product's own help pages are the reference.

### Claude

Claude's documentation, read on 2026-12-24
([custom connectors](https://claude.com/docs/connectors/custom/add-unlisted)):

- a custom connector with no sign-in can be added on the Free, Pro,
  Max, Ultra, Team and Enterprise plans. Free allows one. On Team and
  Enterprise an Owner adds it;
- Claude connects from Anthropic's servers, so the address must be on
  the public internet on port 443;
- on Free, Pro, Max or Ultra: open
  [the connectors directory](https://claude.ai/customize/connectors),
  select **Add**, then **Add custom connector**, enter the link,
  continue, choose **No sign-in**, select **Add**, and **Connect** if
  it is shown.

**Nobody has run this release with Claude.**

### ChatGPT

OpenAI's help page, read on 2026-12-24
([developer mode and MCP apps](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt)),
lists custom MCP servers for the Business, Enterprise and Edu plans,
on the web only. A user reported on 2026-12-21 that it worked on the
Plus plan, with the first public version; the maintainer did not run
that again, and a plan can change.

The button on the set-up page opens ChatGPT with a request for help.
Paste the link into ChatGPT's settings form, not into the chat, and
choose no authentication.

### Muse

The set-up page gives four lines to paste into a Muse chat, which ask
Muse to make the connector. **The lines hold your key**, and they stay
in that chat's history: do not share or export the chat. A user
reported on 2026-12-21 that they used the first public version with
Muse in Taiwan and in Hong Kong. Not run again by the maintainer, and
nothing here was checked against Meta's documentation.

### Tools on this machine

A tool that runs on this machine and calls the address itself needs no
public address: `http://localhost:18080/c/<key>/mcp`. Not tried with a
real tool. Claude's connectors do not count here: they call from
Anthropic's servers.

Then ask: "What did I miss on WhatsApp?"

## 7. Day to day

- **What is new.** The tool `whats_new` remembers for each assistant
  where it stopped. **Give each assistant its own link** (section 6),
  so that two assistants do not take each other's news. Details:
  `../docs/CONFIGURATION.md`, section 2.
- **A link for each assistant**: see "A link for each assistant"
  below.
- **Reading places**: see "Where each assistant stopped" below.
- **Just after a start** (10 minutes), and after trouble with the
  bridge (until 10 minutes after the first look that works again),
  every reading place is held: `whats_new` says that older messages
  can still arrive, and keeps your place where it is. The answer after
  a start reads: "This server was started a short time ago: older
  messages can still arrive, and your next call shows what has arrived
  by then. Your place stays at (time) for now: what you were shown is
  left out next time." Limits: `../docs/CONFIGURATION.md`, section
  2.1.1.
- **A new key for the first link**: `./setup.sh new-key`. The old one
  stops at once; no restart. Do this when the link may have been seen
  by somebody else. It replaces the first link only: for a named link,
  `./setup.sh link new-key <name>`.
- **What the assistant may do.** `./setup.sh level core` (read only:
  nothing is sent or changed; the default), `./setup.sh level
  extended` (also read only, with media, contacts and groups) or
  `./setup.sh level full` (also send, edit and delete). It takes
  effect at the next request; an assistant may have to refresh the
  connector to see new tools. An installation keeps its level when you
  update.
- **Update**, **back up**, **restore** and **uninstall**: see below.
- **Stop.** `docker compose down`. Start again with
  `docker compose up -d`.

### Back up

Stop first: a copy of a running database can be broken.

```sh
docker compose stop
```

Copy the directory `data/` and the file `.env` (both in
`quickstart/`) to a safe place, then:

```sh
docker compose start
```

The copy holds the WhatsApp session, every archived message and the
hashes of your keys: keep it as you keep a password.

### Restore

Put `data/` and `.env` into `quickstart/` of a clone. The files must
belong to the user who runs this, and `GATEWAY_UID` and `GATEWAY_GID`
in `.env` must be that user's numbers (`id -u`, `id -g`). Then
`docker compose up -d --build`. A restore was not tried.

### Update

Back up first. Then:

```sh
git pull
docker compose up -d --build
```

This builds the Gateway and the bridge of the new version. Your links,
levels, WhatsApp session, message archive and reading places are in
`data/` and `.env`, and stay. Tried from the first public version on an
installation that was not linked; not tried on a linked one.

There is no automatic notice of a new version.
`../CHANGELOG.md` says what each one changed.
`curl http://localhost:18080/livez` shows the version that runs.

**An installation made before 0.8.0 with no level named keeps
`full`**: its assistants can send as you. To lower it:
`./setup.sh level core`.

### Uninstall

These steps were not run as one list.

1. `docker compose down`
2. On the phone, in WhatsApp: **Settings > Linked devices**, and log
   out this device.
3. Close the public address, if you made one: `tailscale funnel reset`,
   or stop `cloudflared`, run `cloudflared tunnel delete wa-gateway`,
   and remove the DNS name in Cloudflare's dashboard.
4. Delete the images:
   `docker image rm local/whatsapp-mcp:quickstart-76c55b1 local/whatthebridge-gateway:quickstart`
   (an updated installation can also have an older
   `local/whatsapp-mcp` image: `docker image ls` shows them). Docker's
   build cache stays until you prune it.
5. Delete `data/` and `.env`. This removes the archive and the keys.
6. Remove the connector in each assistant.

### A link for each assistant

```sh
./setup.sh link add claude
```

This prints a new connector link and its set-up page, once. Paste it
into that one assistant. The link has its own key, its own level and
its own reading place. The first link of `./setup.sh init` goes on
working.

| Command | What it does |
|---|---|
| `./setup.sh link add <name> [core\|extended\|full]` | A new link. With no level: `core`, read only |
| `./setup.sh link list` | Every link: level, what it can do now, the date of its present key |
| `./setup.sh link level <name> <level>` | Another level for one link |
| `./setup.sh link new-key <name>` | A new key. Same name, level and reading place |
| `./setup.sh link revoke <name>` | The link stops. The others go on |
| `./setup.sh link revoke default` | The first link stops. `./setup.sh new-key` makes a new one |

- **Names**: 1 to 24 lower case letters, digits or hyphens, not
  starting with a hyphen. Not `default`, `core`, `extended`, `full`
  or `all`. At most 8 links.
- **Levels**: a link does the lower of its own level and the level of
  the account. `./setup.sh level` sets the account's level, so it is
  the most any link can do. To let one assistant send, set the account
  to `full` and only that link to `full`. The first link then can send
  too.
- **Reading place**: a named link needs no reader name. The first
  link works as before: there an assistant passes its own name as
  `reader`, and assistants that pass none share one place. For an
  assistant of its own, make a named link. For a scheduled task
  that needs a place of its own, tell the task to call `whats_new`
  with `reader` and a task name. A link has at most 4 places: its own
  and 3 more.
- **Old names**: a link named `claude` that has no reading place yet
  goes on where the reader `claude` of your first link stopped. A link
  added again under a name used before goes on where that name
  stopped. To start fresh, delete those places first (below).
- **Linking WhatsApp**: a named link cannot start it. Run
  `./setup.sh pair`, or ask through the first link.
- **Revoke** takes effect at the next request. The reading place
  stays. A link added later under the same name goes on from it.
  `./setup.sh readers forget <name>` deletes it: a link of that name
  then starts 24 hours back.
- All links share the limit of requests per minute of the account.

`./setup.sh link list` prints, for example:

```text
name                      level     can do now          key made
default                   account   core                2026-12-24
claude                    core      core                2026-12-24
chatgpt                   core      core                2026-12-24
```

A revoked first link shows `nothing (revoked)`.

The links are in `data/secrets/friend-a.links`. It holds the SHA-256
of each key, never a key. If you edit it by hand and a line is wrong,
all named links stop until it is mended. `./setup.sh link list` says
which line.

### Where each assistant stopped

```sh
./setup.sh readers
```

This lists every reading place: link, reader, where its next look
starts, and its last look (UTC; a look that changes nothing is noted
at most once a day). It changes nothing. For example:

```text
link     reader   place                 last look
default  default  2026-12-23T23:53:20Z  2026-12-23T23:55:00Z
claude   claude   2026-12-24T00:10:00Z  2026-12-24T00:11:40Z
claude   morning  2026-12-23T18:20:00Z  2026-12-23T18:21:40Z
```

```sh
./setup.sh readers forget <link> [<reader>]
```

This deletes the place of one reader, or of all readers of a link.
`default` is the first link. Write the names as the list prints them.
The Gateway is stopped for the change and started again: a running one
would write the place back. The next look of a deleted reader is a
first look that covers 24 hours, also on a named link. After the
restart **every** reading place is held for 10 minutes, and answers
say so.

A paused or restarting Gateway is refused, with the command to run
first. If the started Gateway does not answer, the command says so. If
it was killed, or the machine restarted in the middle, the next
command says how to start the Gateway and remove the lock.

Both need Docker, and the image of the present code: after an update,
run `docker compose up -d --build` first.

## 8. An address for assistants in the cloud

An assistant in the cloud calls from its company's servers. It needs
an `https://` address that reaches port 18080 of this machine (or the
port that you chose). This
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

If the shell says `command not found` on a Mac: the Mac App Store app
of Tailscale puts no `tailscale` command on the PATH. Use
`/Applications/Tailscale.app/Contents/MacOS/Tailscale` in its place.

The second command shows the public address. It has the form
`https://<machine>.<tailnet>.ts.net`. Give it to `./setup.sh address`.
To close it again: `tailscale funnel reset`.

Tailscale's [page on Funnel](https://tailscale.com/kb/1223/funnel)
says that its relays cannot decrypt what passes: the
encryption ends at Tailscale's own program on your machine. Tailscale
also writes that Funnel is a beta feature and has limits on bandwidth.

### 8.2 Cloudflare Tunnel, with a domain of your own

You need: a Cloudflare account, a domain that Cloudflare serves, and
the program `cloudflared` on this machine. On a Mac with Homebrew:
`brew install cloudflared`. On Linux, Cloudflare has packages at
`pkg.cloudflare.com`.

Do these in order. First the tunnel, with a name of your own domain in
place of `wa.example.org`:

```sh
cloudflared tunnel login
cloudflared tunnel create wa-gateway
cloudflared tunnel route dns wa-gateway wa.example.org
cloudflared tunnel run --url http://localhost:18080 wa-gateway
```

The first command opens a browser for the sign-in. The last one goes
on running: leave it, and open a second terminal (to have it start by
itself, see Cloudflare's page on running `cloudflared` as a service).
Then, in the second terminal, the two commands above:
`./setup.sh address https://wa.example.org` and
`docker compose up -d`.

`cloudflared tunnel create` writes a file with the tunnel's secret into
`.cloudflared` in your home directory: keep it to yourself.

The public name is served by Cloudflare's servers, and the encryption
ends there: Cloudflare can read what passes.

**Do not use a "quick tunnel"** (`cloudflared tunnel --url …` with no
name, which gives an address under `trycloudflare.com`). Cloudflare's
[page on quick tunnels](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)
says that they do not support Server-Sent Events, and the Gateway can
answer with them. The name also changes at every start.

### 8.3 Other machines of your own network

This is plain `http`: everybody on that network can read the key and
your messages as they pass. Do it only on a network where you trust
every device, and never on a shared or public one. On a server with a
public address this puts the Gateway on the internet: Docker opens the
port past a host firewall such as ufw. There, keep the default and put
a reverse proxy with `https` in front.

In `.env`, set `GATEWAY_LISTEN=0.0.0.0:18080`. Then give the set-up the
address of this machine on your network, with the same port
(`192.168.1.10` stands for yours), and start the Gateway anew:

```sh
./setup.sh address http://192.168.1.10:18080
docker compose up -d
```

Without the second step your links keep saying `localhost`. Your keys
stay the same: put the new address in front of each link. Not tried
from another machine.

## 9. When something is wrong

| What you see | What to do |
|---|---|
| `docker compose up --build` stops while it downloads (`go mod download`, `npm ci`, an image), with words such as "unexpected EOF" or "timeout" | The connection broke. Run the same command again: it goes on from what it has. This was seen once here |
| `docker compose up --build` stops in `npm run typecheck` | The build checks the types of the code, and makes no image from a tree that fails. Please open an issue with the last 30 lines of the output |
| `docker compose up` says `port is already allocated` or `address already in use` | Another program has that port. For a local address: `./setup.sh address http://localhost:18090`, then `docker compose up -d`; your links then start with that address. With a public address: change the port in `GATEWAY_LISTEN` in `.env`, run `docker compose up -d`, and point your tunnel or proxy at the new port |
| The Gateway stops at once | `docker compose logs gateway`: the last line (`gateway_start_refused`) names the setting and the rule. `WHATTHEBRIDGE_PUBLIC_ORIGIN` there is `GATEWAY_PUBLIC_ORIGIN` in `.env` |
| `./setup.sh init` says "set up already" | It never overwrites. For a new key: `./setup.sh new-key` |
| `./setup.sh` says that Docker has containers of the project "made from another directory" | You have a second clone. Go to the directory it names and update there. Nothing was changed |
| `./setup.sh` says that another one "is at work, or one was cut off" | One command writes at a time. Wait, or follow the message to remove the lock |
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
| `data/secrets/friend-a.links` | The named links: name, level and SHA-256 of each key |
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
