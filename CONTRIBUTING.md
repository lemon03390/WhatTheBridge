# Contributing

Thank you for looking. This is a personal project, done in spare time,
so an answer can take a while.

## Run the checks

```sh
npm ci
npm run typecheck
npm test
shellcheck quickstart/setup.sh
sh integration/quickstart/run.sh
```

Node 22. The last line starts real containers with a synthetic
WhatsApp bridge: it needs Docker with Compose 2.24 or later, `curl` and
`python3`. It needs no WhatsApp account. The CI workflow of this
repository is set to run the others on Linux; it does not run the
rehearsal.

A change of behaviour comes with a test that fails without it.

`server.json` in the root is what the official MCP Registry reads about
this project; its version follows the release.

## How a change gets in

This repository is made by an export from a repository that is not
public, where the work is done. So a pull request is not merged as it
is: the next export would overwrite it. The maintainer takes the change
over by hand, names you in the CHANGELOG if you like, and closes the
pull request with a note that says which release holds it.

You are welcome to open one all the same: it is the clearest way to say
what you mean. An issue with a good description is just as useful.

## Never include

Connector links, keys, tokens, telephone numbers, messages, or the
output of `docker compose config` or `docker inspect`. See
[SECURITY.md](SECURITY.md) for security problems.
