# Security

## Reporting a problem

Please do not open a public issue for a security problem.

Use **Report a vulnerability** on the Security tab of this repository:

https://github.com/lemon03390/WhatTheBridge/security/advisories/new

The report is private. If that page is not open to you, open an issue
that says only "security contact wanted", with no details, and wait
for an answer there. This is a personal project: there is no fixed
time for an answer, and no reward.

Never put a connector link, a key, a token, a phone number or a
message of yours into an issue or a report. The output of
`docker compose config` and `docker inspect` holds a token: do not
paste it either.

## What this project can and cannot protect

- A connector link is the key to your WhatsApp account. Whoever has
  it can do as you what the level of that link allows. Keep it as you
  keep a password.
- Make a link for each assistant (`./setup.sh link add <name>`), so
  that one can be replaced or revoked alone: `./setup.sh link new-key
  <name>` or `./setup.sh link revoke <name>`. For the first link:
  `./setup.sh new-key` or `./setup.sh link revoke default`.
- A link is read only (`core`) unless you give it more. The level of
  the account (`./setup.sh level`) is the ceiling of every link, and
  the first link has that level.
- The Gateway takes at most 120 requests a minute for the account,
  shared by all links. It limits how fast a caller can use the
  Gateway. It is not a limit on sending and not a protection against a
  ban of your account.
- The archive of your messages in `quickstart/data/bridge/` is not
  encrypted. Protect the machine and its disk.
- An assistant that reads your chats also reads what other people
  wrote to you. A message can try to give the assistant orders. Stay
  at the level `core` (the default: read only, nothing is sent or
  changed) unless you want it to do more.
- The WhatsApp bridge is a separate project that nobody of this
  project has audited. Report problems of the bridge to its own
  project.
- The Gateway is made to listen on your own machine, behind an address
  that you choose. Plain `http` on a network lets everybody on that
  network read the key.
