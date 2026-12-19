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

- The connector link is the key to your WhatsApp account. Whoever has
  it can read and send as you, within the level you set. Keep it as
  you keep a password, and replace it with `./setup.sh new-key` when
  somebody else may have seen it.
- The archive of your messages in `quickstart/data/bridge/` is not
  encrypted. Protect the machine and its disk.
- An assistant that reads your chats also reads what other people
  wrote to you. A message can try to give the assistant orders. Use a
  lower level (`./setup.sh level core`) when you only want it to read.
- The WhatsApp bridge is a separate project that nobody of this
  project has audited. Report problems of the bridge to its own
  project.
- The Gateway is made to listen on your own machine, behind an address
  that you choose. Plain `http` on a network lets everybody on that
  network read the key.
