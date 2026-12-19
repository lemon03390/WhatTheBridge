# For an AI agent that was asked to set this up

A person told you to clone this repository and get it running. This
page says what you can do alone, and where you must stop and ask. The
full guide for people is [quickstart/README.md](quickstart/README.md).

This is for macOS and Linux. On Windows, stop and say so.

## Before you run anything, tell the person

Say these four things in your own words, and go on only after a yes:

1. This links their WhatsApp account through an unofficial client.
   WhatsApp can limit or ban an account that uses one.
2. The assistant that they connect will read their chats, which are
   also other people's messages, and at the level `full` it can send
   as them.
3. The connector link that the set-up prints is the key to their
   WhatsApp. Whoever has it has the account.
4. If you run the set-up, the link comes out in your terminal and in
   this conversation, and so the company that runs you sees it. If
   they do not want that, they run `./setup.sh init` themselves in a
   terminal of their own (step 3), and you go on from step 4.

## Rules

- Never use `sudo`, and never run as root. `./setup.sh init` refuses.
- Never delete `data/` or `.env`, and never run
  `docker compose down -v`, on your own: `data/` holds the WhatsApp
  session and every archived message. If `init` says "set up already"
  or "not whole", stop and ask.
- If port 18080 is taken (`docker compose up` says so), stop and ask.
  Do not stop another person's program.
- The connector link holds the key. Show it to the person once, in
  your answer. Do not write it into a file, a note, a memory, a log,
  an issue or a commit, and do not send it anywhere else.
- Do not open the machine to a network or to the internet without a
  clear yes: no change of `GATEWAY_LISTEN`, no tunnel.
- Do not send a WhatsApp message to anybody as a test.
- Do not paste the output of `docker compose config` or
  `docker inspect` anywhere: it holds a token.
- Do not read, change or copy anything under `quickstart/data/`.

## Steps

All commands run in the directory `quickstart/` of the clone.

1. **Check the machine.** `docker compose version` and `docker info`
   must both work without `sudo`. If Docker is missing or not running,
   stop: that is the person's step.
2. **Ask two things.**
   - The level: `core` (read messages), `extended` (also media and
     people) or `full` (also send and change). If they do not know,
     take `core`; they can change it later with `./setup.sh level`.
   - Where their assistant runs. On this same machine:
     `http://localhost:18080` is enough. In the cloud (Claude,
     ChatGPT, Muse): they need a public `https` address first; see
     "Public address" below.
3. **Set up.**
   ```sh
   ./setup.sh init http://localhost:18080 core
   ```
   Use their level. Start with `http://localhost:18080` also when a
   public address comes later: `./setup.sh address` changes it. The
   output has two links: the connector link (`…/c/<key>/mcp`) and the
   set-up page (`…/c/<key>/setup`). They are shown only now.
4. **Start.**
   ```sh
   docker compose up -d --build
   curl -s http://localhost:18080/livez
   ```
   The first command takes some minutes the first time. The answer of
   the second must hold `"status":"ok"`; the Gateway can need some
   seconds, so try again for half a minute. If the build stops while
   it downloads something ("unexpected EOF", "timeout"), the
   connection broke: run the same command again. If the build stops in
   `npm test`, run it once more; if it stops again, report the last
   30 lines of its output and stop.
5. **Link WhatsApp. This needs the person and their phone.** The QR
   code is good for about three minutes. Ask the person to run this
   in a terminal of their own, in `quickstart/`:
   ```sh
   ./setup.sh pair
   ```
   and to scan the code in WhatsApp under Settings > Linked devices >
   Link a device. The command does not end by itself: it goes on
   showing the bridge's output until Ctrl-C. So run it yourself only
   if the person sees your terminal output as it comes, and then with
   a time limit of about three minutes or in the background.
   Afterwards
   `curl -s http://localhost:18080/healthz` must show
   `"usableInstances":["friend-a"]` (`friend-a` is the name of the one
   account slot).
6. **Hand over the link.** The person adds the connector link to their
   assistant as a custom connector or remote MCP server, with no
   sign-in. The set-up page has the steps for Claude, ChatGPT and
   Muse. Do not add it to yourself unless they ask.

## Public address (only when the person asks for it)

Assistants in the cloud need an `https` address that reaches port
18080 of this machine. Two ways are written out, with their commands,
in section 8 of [quickstart/README.md](quickstart/README.md): Tailscale
Funnel and a Cloudflare Tunnel with the person's own domain. Both need
an account of the person and a sign-in in a browser: those are their
steps. Do not use a Cloudflare "quick tunnel" (a `trycloudflare.com`
address): it does not carry the event streams that the Gateway can
answer with, and its name changes at every start.

When the address is there:

```sh
./setup.sh address https://<the public name>
docker compose up -d
```

The key stays the same: the connector link is the old one with the new
address in front.

## What to tell the person at the end

- What runs (`docker compose ps`), at which address, at which level.
- Whether WhatsApp is linked (`/healthz`).
- That you wrote the link into no file. (It is in this conversation,
  as you said at the start.)
- What you did not do, and why.

When something fails, section 9 of the guide has the usual causes.
