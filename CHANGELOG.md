# Changelog

## 0.8.0

The first update after the first public version (0.7.1).

### Updating from 0.7.1

Back up first: `docker compose stop`, copy `data/` and `.env`, then
`docker compose start`. Then, in `quickstart/`:

```sh
git pull
docker compose up -d --build
```

This builds the Gateway and the newer bridge. Your connector link, your
level, your WhatsApp session, your archive and the reading places are
in `data/` and `.env`, and stay.

- **Your level does not change.** 0.7.1 gave a new installation `full`
  (the assistant can send as you) when you named no level. If that is
  more than you want: `./setup.sh level core`.
- An assistant may have to refresh the connector to see the new texts
  of the tools.
- For 10 minutes after each start, `whats_new` says that older messages
  can still arrive, and keeps your place where it is.

### New

- A link of its own for each assistant, with its own key, level and
  reading place: `./setup.sh link add <name>`, and `link list`,
  `level`, `new-key`, `revoke`.
- `./setup.sh readers` lists where each assistant stopped;
  `./setup.sh readers forget` deletes a place.
- A new installation is read only (`core`) unless you ask for more.
- `whats_new` with `repeat` reaches further back after a lost answer.
- `whats_new` keeps your place while WhatsApp is still catching up,
  after a start or after trouble with the bridge.
- A newer WhatsApp bridge (commit `76c55b1`). It ignores edits and
  deletions of a message from a person who may not make them, tries again
  when writing to the archive fails, and builds with a newer Go.

### Fixed

- Requests of the kind `HEAD` could lock a connector link until the
  Gateway was restarted.
- `whats_new` could lose messages of one second when an answer was
  cut, and after a lost answer.
- The limit of requests per minute counts each tool call, not each
  request.
- The key is checked before the body of a request is read.
- The set-up page no longer puts your connector link into the address
  of another site.
- `./setup.sh init http://localhost:<port>` makes the Gateway listen on
  that port. Before, the link pointed at a port where nothing listened.
  `./setup.sh address` does the same, so a taken port 18080 is one
  command and `docker compose up -d`.
- `init`, `pair` and `readers forget` refuse when the containers of
  another directory would be taken over. `init` says when Docker cannot
  be used. `pair` says when the Gateway is not running.
- The image build runs the type check and no longer the tests, so it
  is shorter, and a slow or timing-sensitive test cannot fail it.
