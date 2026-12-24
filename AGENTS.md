# For an AI agent that was asked to set this up

A person told you to clone this repository and get it running. This
page says what you do, what the person does, and where you stop and
ask. The full guide for people is
[quickstart/README.md](quickstart/README.md).

This is for macOS and Linux. On Windows, stop and say so.

## Before you run anything, tell the person

Say these three things in your own words, and go on only after a yes:

1. This links their WhatsApp account through an unofficial client.
   WhatsApp can limit or ban an account that uses one.
2. The assistant that they connect will read their chats, which are
   also other people's messages. At the level `full` it can send as
   them.
3. A connector link is the key to their WhatsApp. Whoever has it has
   the account. So they will run the commands that print a link, in a
   terminal of their own.

## Rules

- Never use `sudo`, and never run as root.
- **The installation lives inside the clone.** The keys, the WhatsApp
  session and every archived message are in `quickstart/data/` and
  `quickstart/.env`, which git does not track. Never run `git clean`,
  never delete or move the directory, never clone again over it or
  beside it, and never delete `data/` or `.env`.
- **The clone must be on a disk of the machine itself**, not in a
  synced folder (iCloud Drive, Dropbox, OneDrive) and not on a network
  share: the bridge keeps a database in `data/`.
- **To update, back up first.** Ask the person to make the backup as
  the guide describes ([Back up](quickstart/README.md#back-up)); do
  not read or copy `quickstart/data/` yourself. Then `git pull`, then
  `docker compose up -d --build`.
- Never run any of these unless the person asks for it by what it
  does: `./setup.sh new-key`, `./setup.sh link new-key`,
  `./setup.sh link revoke`, `./setup.sh readers forget`,
  `docker compose down -v` (a precaution: the data here is in a
  directory, which `-v` does not delete).
- Do not change the address of a set-up that works
  (`./setup.sh address`) unless the person asks: links with the old
  address can stop reaching it.
- Never raise a level unless the person asks: not with
  `./setup.sh level`, not with `./setup.sh link level`, and not as the
  last word of `init` or `link add`.
- **Never print or store a connector link** anywhere but the terminal
  that the person reads. Do not run `init`, `new-key`, `link add` or
  `link new-key` yourself: their output holds a link, and would end up
  in your conversation. Do not ask the person to paste a link to you.
- Do not open the machine to a network or to the internet without a
  clear yes: no change of `GATEWAY_LISTEN`, no tunnel.
- Do not send a WhatsApp message to anybody as a test.
- Do not run `docker compose config` or `docker inspect`: their
  output holds a token, and it would be in your conversation.
- Do not read, change or copy anything under `quickstart/data/`.

## What you ask the person for

- The scan of the QR code with their phone.
- Which assistants they use, and where each one runs.
- The way to a public address, when an assistant runs in the cloud.
- Any level above `core`. Do not offer it unless they want the
  assistant to send or to see media.

## Steps

All commands run in the directory `quickstart/` of the clone.

1. **Check where the clone is, and the machine.** Run `pwd -P` and
   `df .`. If the clone is in a synced folder or on a network share,
   stop before anything is set up and tell the person: the bridge keeps
   a database in `data/`. A Desktop or Documents folder that a cloud
   service syncs counts too; ask if you cannot tell. Then
   `git --version`, `docker compose version` and `docker info` must
   work without `sudo`, and on Linux `docker buildx version` too. If Docker is missing, stop:
   the person installs it. If `docker info` fails because Docker is not
   running, ask the person to start it (on a Mac: open Docker Desktop),
   then check again.
2. **Check what is there.** If `.env` or `data/` exists, the set-up was
   done: do not run `init`. Say so and ask what they want. Run
   `docker compose ls --all`: if it lists the project
   `whatthebridge-quickstart` with a configuration file in another
   directory, stop and tell them which directory it is.
3. **Set up. The person runs this**, in their own terminal:
   ```sh
   ./setup.sh init http://localhost:18080
   ```
   With no level it is `core`: read only, nothing is sent or changed.
   It prints a link once; they keep it in a password manager. If it
   says "set up already" or "not whole", stop and ask.
4. **Start.**
   ```sh
   docker compose up -d --build
   curl -s http://localhost:18080/livez
   ```
   The first command takes some minutes the first time. The answer of
   the second must hold `"status":"ok"`; try again for half a minute.
   If the build stops while it downloads something ("unexpected EOF",
   "timeout"), run the same command again. If it stops in
   `npm run typecheck`, report the last 30 lines and stop.

   If `up` says that the port is taken ("port is already allocated" or
   "address already in use"), do not stop the other program. Ask the
   person, then:
   ```sh
   ./setup.sh address http://localhost:18090
   docker compose up -d
   ```
   Use 18090 in place of 18080 from here on.
5. **Link WhatsApp. This needs the person and their phone.** Ask them
   to run this in their own terminal:
   ```sh
   ./setup.sh pair
   ```
   and to scan the code in WhatsApp under Settings > Linked devices >
   Link a device, then to press Ctrl-C. The bridge offers codes for
   about three minutes; if they were too late, they run it again.
   Afterwards `curl -s http://localhost:18080/healthz` must show
   `"usableInstances":["friend-a"]` (`friend-a` is the name of the one
   account slot).
6. **The public address, before any link goes to a cloud assistant.**
   Claude, ChatGPT and Muse call from their companies' servers and
   cannot reach `localhost`. Skip this step only when every assistant
   runs on this machine. Section 8 of
   [the guide](quickstart/README.md#8-an-address-for-assistants-in-the-cloud)
   has two ways, Tailscale Funnel and a Cloudflare Tunnel with the
   person's own domain. Ask which. Each needs an account and a sign-in
   in a browser: those are their steps. Do not use a Cloudflare "quick
   tunnel" (a `trycloudflare.com` address). Then:
   ```sh
   ./setup.sh address https://<the public name>
   docker compose up -d
   ```
   Ask them to open `https://<the public name>/livez` from outside
   their network.
7. **A link for each assistant. The person runs this**, once for each,
   in their own terminal:
   ```sh
   ./setup.sh link add <name>
   ```
   The name is theirs to choose, for example `claude`: lower case
   letters, digits and hyphens. The link starts with the address of
   step 6. They paste it into that one assistant, as a custom connector
   or remote MCP server with no sign-in (section 6 of the guide). Do
   not add it to yourself unless they ask.

   The first link, of step 3, has the level of the account. If they
   raise that level for one assistant, tell them that the first link
   gets it too, and that `./setup.sh link revoke default` closes it.

## What to tell the person at the end

- What runs (`docker compose ps`), at which address.
- The links and their levels (`./setup.sh link list` prints no key).
- Whether WhatsApp is linked (`/healthz`).
- What you did not do, and why.
- Which of this was not tried by the project: see "What was tried, and
  what was not" in [README.md](README.md).

When something fails, section 9 of the guide has the usual causes.
