# WhatTheBridge

[繁體中文](README.zh-Hant.md)

**Ask your AI assistant "what did I miss?" and get the WhatsApp
messages since it last looked. The Gateway keeps the place, so the
assistant remembers nothing.**

**Not an official WhatsApp product. WhatsApp can limit or ban an
account that uses it: read [the risks](#the-risks) before you link a
number.**

## What it looks like

![An example chat: a person asks an assistant what they missed on WhatsApp, and asks again later. The assistant answers only with what is new.](docs/whats-new.svg)

An example. The names and messages are made up, and the words are the
assistant's own: the Gateway gives it the messages, and the assistant
writes the answer.

<details>
<summary>The same example as text</summary>

> **You:** What did I miss on WhatsApp?
>
> **Assistant:** This is my first look, so it covers the last 24 hours:
> 6 messages in 2 chats. In "Hiking group", Ming proposes 9 a.m. on
> Saturday instead of 10, and Jo agrees. Karen asks if you can bring
> the projector on Friday.
>
> *Later.*
>
> **You:** Anything new?
>
> **Assistant:** 2 messages since I last looked. Karen found a
> projector, so you need not bring yours. Ming says to meet at exit B
> of the station.
>
> *Later.*
>
> **You:** Anything new?
>
> **Assistant:** Nothing new.

</details>

`whats_new` marks no message as read in WhatsApp. At the level `full`
an assistant has another tool that can (`mark_read`). Messages that
you sent are left out unless the assistant asks for them.

## What you get

- **Your own machine.** The archive of your messages stays on your
  disk. No server of this project sees it. What an assistant reads
  does go to the company that runs the assistant. A tunnel or a proxy
  that gives your machine a public address carries it too.
- **The kept place.** A scheduled task that remembers nothing from its
  earlier runs can ask as well. (Whether the scheduled tasks of a
  product can use a custom connector was not tried.)
- **A link for each assistant.** Each link has its own level (read
  only by default) and its own place, and you can revoke it alone.

## Quick start

You need macOS or Linux, Docker with Compose, `git`, and a phone with
WhatsApp.

```sh
git clone https://github.com/lemon03390/WhatTheBridge.git
cd WhatTheBridge/quickstart
./setup.sh init http://localhost:18080   # prints your first link, once
docker compose up -d --build             # some minutes the first time
./setup.sh pair                          # shows a QR code
```

Scan the code in WhatsApp: Settings > Linked devices > Link a device.
Stop the view with Ctrl-C.

The level is `core`: **read only, nothing is sent or changed**.

An assistant in the cloud cannot reach `localhost`. Before you connect
one, give your machine a public `https` address
([section 8 of the guide](quickstart/README.md#8-an-address-for-assistants-in-the-cloud)),
and tell the set-up:

```sh
./setup.sh address https://<your public name>
docker compose up -d
```

Then make a link for each assistant, and paste it into that assistant
only, as a custom connector with no sign-in:

```sh
./setup.sh link add claude
```

The guide has [the steps and limits of each
product](quickstart/README.md#6-connect-an-assistant). If an AI agent
does the set-up for you, point it to [AGENTS.md](AGENTS.md).

<details>
<summary>What the set-up prints</summary>

The text of `./setup.sh` at version 0.8.0, from a run with a stand-in
for Docker. Keys are replaced, and the output of Docker and the QR
code are cut.

```text
$ ./setup.sh init http://localhost:18080
Set up in <directory>/quickstart
Next: docker compose up -d --build   (in this directory)
Then: ./setup.sh pair                (to link WhatsApp)

Your connector link. It is your key: whoever has it has your
WhatsApp. Paste it only into an assistant you use.

    http://localhost:18080/c/<your-key>/mcp

The page with the steps for Claude, ChatGPT and Muse:

    http://localhost:18080/c/<your-key>/setup

The key is shown only now. If you lose it: ./setup.sh new-key

The level core: read only, nothing is sent or changed.
[...]
A link of its own for each assistant: ./setup.sh link add <name>

$ docker compose up -d --build
[...]

$ ./setup.sh pair
Starting the bridge anew for a QR code …
[...]
On the phone, in WhatsApp: Settings > Linked devices >
Link a device. Scan the code below. Stop this view with
Ctrl-C; the bridge goes on running. No code after a minute?
Run this again.
[...]

$ ./setup.sh link add claude
The link 'claude' is made. Level core: read only, nothing is sent or changed.
It is for one assistant: it has a place of its own in whats_new.
[...]
    http://localhost:18080/c/<your-key>/mcp
[...]
```

</details>

## Day to day

Run these in `quickstart/`.

| Command | What it does |
|---|---|
| `./setup.sh link list` | Every link, its level and the date of its key |
| `./setup.sh link revoke <name>` | One link stops. The others go on |
| `./setup.sh readers` | Where each assistant stopped reading |
| `./setup.sh level core` | Sets the most any link may do (`core`, `extended`, `full`) |
| `git pull`, then `docker compose up -d --build` | Update. [Back up first](quickstart/README.md#update) |

## Levels and tools

The level of a link decides which tools its assistant sees. The level
of the account (`./setup.sh level`) is the ceiling of every link. To
let one assistant send, set the account to `full` and that one link to
`full`:

```sh
./setup.sh level full
./setup.sh link level claude full
```

The first link (from `init`) follows the level of the account, so it
can then send too. `./setup.sh link revoke default` closes it.

The levels cover the 36 tools of the bridge. What each of them does is
in the bridge's documentation.

| Level | Tools |
|---|---|
| `core`: read only, nothing is sent or changed | `connection_status`, `recent_messages`, `list_chats`, `list_messages`, `search_messages`, `search_contacts`, `message_context` |
| `extended`: read only, also media and people | `get_media`, `contact_info`, `group_info`, `list_calls`, `message_receipts`, `poll_results`, `get_profile_picture`, `list_status_updates` |
| `full`: also send and change | `check_number`, `fetch_older_messages`, `create_group`, `delete_message`, `edit_message`, `forward_message`, `group_invite_link`, `leave_group`, `mark_read`, `post_status`, `react`, `reject_call`, `send_contact`, `send_location`, `send_media`, `send_message`, `send_poll`, `set_chat_state`, `set_disappearing_timer`, `set_group_info`, `update_group_members` |
| Every level, from the Gateway | `whats_new`, `connect_whatsapp` |

Each level has the tools of the levels above it in this table. All
links of the account share one limit of 120 requests a minute. It is
not a limit on sending, and it does not protect against a ban. The
details of `whats_new` and the settings are in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Compared with the bridge alone

```
your assistant ──https──▶ Gateway (this repository) ──▶ bridge ──▶ WhatsApp
```

The **bridge** is a separate open-source project by another author,
[StephanMeijer/whatsapp-mcp](https://github.com/StephanMeijer/whatsapp-mcp)
(MPL-2.0). It links to your account as a linked device, keeps the
archive, and has the tools. This repository does not contain it: the
quick start builds it on your machine from one fixed commit.

By its own documentation, the bridge alone already serves remote MCP
over HTTP, requires a bearer token and has a read-only switch. If your
assistant lets you add a request header, the bridge behind your own
`https` may be all you need (this project has not tried that). The
Gateway adds:

- a link with the key in its address, for a product that takes only an
  address;
- a link and a level for each assistant;
- the kept place (`whats_new`);
- a web page with the QR code, which the assistant can give you (the
  bridge prints the code in its log and serves it as an image that
  needs the token);
- the level `extended`;
- a set-up script and a Compose file.

## What was tried, and what was not

**Run by the maintainer on 2026-12-24, on the 0.8.0 code**, from the
files of this repository, on macOS (Apple silicon, Docker Desktop):

- with a synthetic bridge in real containers: the set-up, a linked
  state, reading, the levels, another address, a new key, a named link
  and its revocation, `readers` and `readers forget`, a restart
  (`integration/quickstart/run.sh`);
- with the real bridge: the quick start up to the QR code. **The code
  was shown and not scanned.** Also a named link, and requests through
  the Gateway by key. `readers forget` had no place to delete there:
  it succeeded only with the synthetic bridge;
- an update from the first public version (0.7.1) of an installation
  that was not linked: keys and level were kept;
- the test suite in a Linux container with Node 22;
- both images built and started for `linux/amd64`, emulated.

**Reported by a user, not run again by the maintainer:** on
2026-12-21 a user cloned the first public version (not 0.8.0), linked
a real phone, and used it with ChatGPT on the Plus plan, and with Muse
in Taiwan and in Hong Kong.

**Not tried:**

- a phone scan with 0.8.0;
- a real assistant with 0.8.0 (nobody has run this release with
  Claude);
- a public address by Tailscale Funnel or Cloudflare Tunnel;
- a Linux host;
- real Intel or AMD hardware;
- the update of a **linked** installation;
- the CI workflow on GitHub.

If you try one of these, please open an issue with what you saw. Leave
out every link, key, number and message.

## The risks

- **Your account.** This works through an unofficial client. It is not
  affiliated with, or endorsed by, WhatsApp or Meta. WhatsApp's terms
  do not allow unofficial clients, and **WhatsApp can limit or ban an
  account that uses one**. Nobody can take that risk away. Do not link
  a number that you cannot afford to lose, and never one that
  customers or clients use to reach you. No bulk messages, no
  marketing, no messages to people who did not write to you first.
- **Your messages.** What an assistant reads goes to the company that
  runs it, under your agreement with that company.
- **Other people's messages.** Your contacts did not agree to an
  assistant reading what they wrote to you. You answer for that, under
  the law of where you live.
- **Sending as you.** At the level `full` an assistant can send, edit
  and delete messages and manage groups. A message in a chat can try
  to give the assistant orders. Ask it to show you a message before it
  sends.
- **The link is the key.** Whoever has a connector link has your
  WhatsApp, within the level of that link. The key is part of the
  address, so it can land in the history of a browser and in the log
  of a proxy or tunnel.
- **Your disk.** The archive is not encrypted. Turn on the disk
  encryption of the machine.
- **The bridge.** Nobody of this project has audited it.

There is no warranty (see the licence). Nobody of this project is
liable for a limited or banned account, or for anything that follows
from one.

## Updates, and what comes next

This is a personal project, done in spare time. The intent is to keep
it working: an unofficial bridge can stop working when WhatsApp
changes something, and then it takes the time it takes.
[CHANGELOG.md](CHANGELOG.md) says what each version changed.

What is intended next, in this order, with no dates:

1. limiting which chats an assistant can read;
2. an answer to the dependency on the bridge, which one person
   maintains: at least a mirror of the source at the pinned commit;
3. voice messages turned into text.

Several WhatsApp accounts on one host are not promised. An edition for
use at work comes only if a way is found that fits WhatsApp's rules
for businesses.

## Sponsorship

The project is free, and every feature stays free. Sponsorship pays
for the time to keep it working when WhatsApp changes something:
[GitHub Sponsors](https://github.com/sponsors/lemon03390), 2 USD a month, 8 USD a month, or
once. The Sponsor button of this repository leads there too.

## For developers

```sh
npm ci
npm run typecheck
npm test
sh integration/quickstart/run.sh   # real containers, synthetic bridge
```

Node 22. The last line needs Docker with Compose 2.24 or later,
`curl` and `python3`. The image build (`Dockerfile`) runs the type
check; it does not run the tests. See [CONTRIBUTING.md](CONTRIBUTING.md)
and, for security reports, [SECURITY.md](SECURITY.md).

This repository also holds code for an installation with several
accounts (OAuth sign-in, instance names such as `friend-a`, comments
about "the first deployment", placeholders under `gateway.example`). A
single installation runs with the sign-in off and uses one instance.

## Who makes this

One person, as a private project. It has no connection with any
employer or business of its author, and none of them supports it or
answers for it.

## Licence

Apache License 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE).

The bridge has its own licence (MPL-2.0) and its own repository.
WhatsApp, Claude, ChatGPT and Muse are names and trademarks of their
owners. They are named here only to say which products it is meant
for: see [what was tried](#what-was-tried-and-what-was-not).
