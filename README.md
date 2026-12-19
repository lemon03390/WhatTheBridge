# WhatTheBridge

One WhatsApp account for your own AI assistants, on your own machine.

Your assistant (Claude, ChatGPT, Muse, or a tool on your computer) gets
one address with a secret key in it. Through that address it can read
your WhatsApp chats, tell you what is new since it last looked, and,
if you allow it, answer for you. Everything runs in two containers on
a machine that you own.

**This is not an official WhatsApp product.** It is not affiliated
with, or endorsed by, WhatsApp or Meta. It works through an unofficial
client. WhatsApp's terms do not allow that, and **WhatsApp can limit or
ban an account that uses one**. Read "The risks" below before you link
a number.

## What it is

```
your assistant ──https──▶ Gateway (this repository) ──▶ bridge ──▶ WhatsApp
                           one key, levels, whats_new      a linked device
```

- The **Gateway** is this repository. It checks the key, limits what
  the assistant may do (three levels), remembers where each assistant
  stopped reading, and passes the rest to the bridge.
- The **bridge** is a separate open-source project by another author:
  [StephanMeijer/whatsapp-mcp](https://github.com/StephanMeijer/whatsapp-mcp)
  (MPL-2.0). It links to your account as a linked device and keeps an
  archive of your messages on your disk. This repository does not
  contain it; the quick start builds it on your machine from its own
  source at one fixed commit.

## What you get

1. **Your own machine.** The archive of your messages is on your disk.
   No server of this project sees it. What an assistant reads does go
   to the company that runs the assistant, and through whatever
   carries your public address (a tunnel, a proxy).
2. **Read and send.** 36 tools of the bridge, in three levels that you
   choose, and two tools of the Gateway (list below).
3. **One link for the assistant.** A product takes this link when it
   takes a "custom connector" or a "remote MCP server" by its address,
   can reach your address (from the cloud: over `https`), and lets you
   add it with no sign-in. The Gateway serves a page with the steps
   for Claude, ChatGPT and Muse.
4. **"What is new?"** The tool `whats_new` gives the messages since
   that assistant last looked, and keeps the place for each assistant.
5. **A short set-up.** One script and one Compose file. No account
   with this project, no sign-in server, nothing to pay.

## Quick start

You need macOS or Linux, Docker with Compose, and `git`.

```sh
git clone https://github.com/lemon03390/WhatTheBridge.git
cd WhatTheBridge/quickstart
./setup.sh init http://localhost:18080
docker compose up -d --build
./setup.sh pair
```

`init` prints your connector link (keep it; it is shown once).
`up` builds the two containers; the first time this takes some
minutes. `pair` shows a QR code: scan it in WhatsApp on your phone
under Settings > Linked devices > Link a device.

With these commands the assistant may also **send as you** (level
`full`). To start with reading only, end the `init` line with `core`:
`./setup.sh init http://localhost:18080 core`.

**Read [quickstart/README.md](quickstart/README.md) before you start.**
It has every step, day to day commands, and what to do when something
is wrong.

An assistant in the cloud (Claude, ChatGPT, Muse) cannot reach
`localhost`. It needs a public `https` address for this machine.
Section 8 of the guide has the commands for two ways to get one,
Tailscale Funnel and a Cloudflare Tunnel with a domain of your own,
and then one command sets it: `./setup.sh address https://<name>`.

**If an AI agent does the set-up for you**, point it to
[AGENTS.md](AGENTS.md): it says what the agent may do alone and where
it must ask you.

### What was tried, and what was not

- Tried on macOS (Apple silicon, Docker Desktop) with the real bridge:
  a fresh clone of these files, the five commands above up to the QR
  code, and requests through the Gateway by key, as an assistant
  sends them.
- Tried the same way with both containers built and run for
  `linux/amd64` (the kind of an Intel or AMD machine), emulated on
  that Mac.
- Tried with a synthetic bridge in real containers: the rest of the
  flow (linked state, reading, levels, a new key, restart). The script
  is `integration/quickstart/run.sh`.
- **Not tried yet**: the scan with a real phone and what comes after
  it in this single installation, a real assistant with it, a public
  address by either of the two ways, a Linux host, and a real Intel or
  AMD machine. If you try one of these, an issue with what you saw is
  welcome.

## The tools

Your level decides which tools the assistant sees. `./setup.sh level
core` (or `extended`, or `full`) changes it; `full` is the default.

| Level | Tools |
|---|---|
| `core`: read messages | `connection_status`, `recent_messages`, `list_chats`, `list_messages`, `search_messages`, `search_contacts`, `message_context` |
| `extended`: also media and people | `get_media`, `contact_info`, `group_info`, `list_calls`, `message_receipts`, `poll_results`, `get_profile_picture`, `list_status_updates` |
| `full`: also send and change | `check_number`, `fetch_older_messages`, `create_group`, `delete_message`, `edit_message`, `forward_message`, `group_invite_link`, `leave_group`, `mark_read`, `post_status`, `react`, `reject_call`, `send_contact`, `send_location`, `send_media`, `send_message`, `send_poll`, `set_chat_state`, `set_disappearing_timer`, `set_group_info`, `update_group_members` |
| Every level, from the Gateway | `whats_new`, `connect_whatsapp` |

The tools of the three levels are the bridge's own; what each one does
is in the bridge's documentation. Settings of the Gateway and the
details of `whats_new` are in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## The risks

- **Your account.** WhatsApp can limit or ban an account that uses an
  unofficial client. Nobody can take that risk away. Do not link a
  number that you cannot afford to lose, and never one that customers
  or clients use to reach you. No bulk messages, no marketing, no
  messages to people who did not write to you first.
- **Your messages.** What the assistant reads goes to the company that
  runs it, under your agreement with that company.
- **Other people's messages.** Your contacts did not agree to an
  assistant reading what they wrote to you. You answer for that, under
  the law of where you live.
- **Sending as you.** With the level `full` the assistant can send,
  edit and delete messages and manage groups. A message in a chat can
  try to give the assistant orders. Ask it to show you a message
  before it sends.
- **The link is the key.** Whoever has your connector link has your
  WhatsApp.
- **The bridge.** Nobody of this project has audited it.

There is no warranty (see the licence). Nobody of this project is
liable for a limited or banned account, or for anything that follows
from one.

## Updates, and what comes next

This is a personal project, done in spare time. The intent is to keep
it working: an unofficial bridge can stop working when WhatsApp
changes something, and then it takes the time it takes. No promise of
a date.

The project is free and open source. A way to sponsor it with 2 USD
is planned; it is not open yet. The plan that goes with it, as an
intent and with no dates:

- at 20 sponsors: the edition for several accounts on one host (one
  Gateway, a bridge for each person, with the host tools);
- later: an edition for use at work, if a way is found that fits
  WhatsApp's rules for businesses;
- after that: voice messages turned into text.

The code of this repository already serves an installation with
several accounts. That is why you will see an OAuth sign-in, a table
of several instances (`personal`, `friend-a` …) and comments about
host tools and a pairing helper. Comments and tests call that
installation "the first deployment", and its people "the owner" and
"friends"; its public names are replaced here by placeholders under
`gateway.example`. A single installation uses none of this: it runs
with the sign-in off and one instance.

The set-up page, the QR pages and the answers of `connect_whatsapp`
are in English and Traditional Chinese. Everything else is in English.

## For developers

```sh
npm ci
npm run typecheck
npm test
sh integration/quickstart/run.sh   # real containers, synthetic bridge
```

Node 22. The last line needs Docker with Compose 2.24 or later,
`curl` and `python3`. The image build (`Dockerfile`) runs the type
check and the tests too. Security reports: see
[SECURITY.md](SECURITY.md).

## Who makes this

One person, as a private project, in spare time. It has no connection
with any employer or business of its author, and none of them supports
it or answers for it.

## Licence

Apache License 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE).

The bridge has its own licence (MPL-2.0) and its own repository.
WhatsApp, Claude, ChatGPT and Muse are names and trademarks of their
owners. They are named here only to say what this software works with.
