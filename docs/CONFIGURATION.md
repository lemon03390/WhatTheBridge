# Gateway settings and the `whats_new` tool

The Gateway reads its settings from environment variables when it
starts. Every setting has a default (the table in section 1). The
defaults of the public addresses are placeholders under the reserved
name `gateway.example`: an installation sets its own, as
`quickstart/compose.yaml` does. This page also describes the tool
`whats_new` (section 2) and the checks of the start below.

The start is refused, with exit code 1 and a last line
(`gateway_start_refused`) that says why, when:

- a value does not pass its check (the line names the variable and
  the rule, never the value);
- the settings do not fit together (section 1.2);
- a variable starts with `WHATTHEBRIDGE_` (in any case of letters), or is
  one or two letters away from a setting, and is not in the table
  below (a mistyped name would otherwise leave its setting at the
  default without a word). Not counted: the variables that Docker
  links and Kubernetes put into a container for a service whose name
  starts with "whatthebridge" (`…_SERVICE_HOST`, `…_SERVICE_PORT…`,
  `…_PORT_<number>_TCP…`, `…_ENV_…`, `…_PORT` with an address as its
  value, `…_NAME` with a path as its value);
- `WHATTHEBRIDGE_STATE_DIR` is set and the directory is missing or cannot
  be written, or a state file in it cannot be opened.

An empty variable counts as not set.

## 1. Settings

| Variable | Default | Meaning | Check |
|---|---|---|---|
| `WHATTHEBRIDGE_LISTEN_HOST` | `127.0.0.1` | Address the Gateway listens on. `0.0.0.0` listens on every interface | An IP address, with no zone (`%eth0`) |
| `WHATTHEBRIDGE_LISTEN_PORT` | `18080` | Port the Gateway listens on | 1 to 65535 |
| `WHATTHEBRIDGE_PUBLIC_ORIGIN` | `https://mcp.gateway.example` | Public address of the OAuth endpoint `/mcp`. A browser request with another `Origin` is refused, except on key addresses (`/c/…`) | `https://name` or `http://name`, optional port, lower case, no path, no final slash |
| `WHATTHEBRIDGE_CONNECTOR_ORIGIN` | `https://join.gateway.example`, or the public origin when that one is set | Public address in connector links, set-up pages and QR page links | As above |
| `WHATTHEBRIDGE_OAUTH` | `on` | `off`: no OAuth sign-in. Only connector keys open an account | `on` or `off` |
| `WHATTHEBRIDGE_OAUTH_ISSUER` | `https://auth.gateway.example/realms/whatthebridge` | The issuer as the tokens name it | An http or https address, no final slash, no query |
| `WHATTHEBRIDGE_OAUTH_INTERNAL_URL` | `http://127.0.0.1:18082/realms/whatthebridge` | The same issuer as the Gateway reaches it (keys, health check) | As above |
| `WHATTHEBRIDGE_OAUTH_CLIENT_ID` | `whatthebridge-mcp` | The only client whose tokens are accepted | 1 to 128 letters, digits, `.`, `-`, `_` |
| `WHATTHEBRIDGE_BRIDGE_HOST` | `127.0.0.1` | Host of the WhatsApp bridges | See 1.1; no scheme, port, path or brackets |
| `WHATTHEBRIDGE_STATE_DIR` | not set | An existing directory the Gateway may write to. Used for the places of `whats_new` | An absolute path, no `..` part, no space at its start or end |
| `WHATTHEBRIDGE_PAIRING_HELPER` | `on` | `off`: no helper on the host starts a bridge anew for a QR code (section 1.6). For the single installation of `quickstart/` | `on` or `off` |
| `WHATTHEBRIDGE_REGISTRY_PATH` | not set | The account registry file (unchanged) | - |

### 1.1 Not settings, on purpose

- The port of each bridge instance. It comes from the table in
  `src/instances.ts`. The bridge host is a host only, so no setting and
  no registry entry can point an instance at another port.
- A bridge host outside this machine and its private network. The
  Gateway sends the bridge token over plain HTTP, as the bridge
  expects. Accepted: `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`,
  `192.168.0.0/16`, `100.64.0.0/10` (overlay networks such as
  Tailscale), `::1`, `fc00::/7`; a lower-case name with no dot (a
  container or service name, `localhost`), which the resolver of the
  container looks up; and `host.docker.internal`,
  `gateway.docker.internal`, `host.containers.internal`. Refused:
  every other address and name, among them the link-local ranges
  (the metadata service of cloud hosts is there) and names with a
  dot.
- The directory of the token and connector files inside the container
  (`/opt/whatthebridge/secrets`). Mount the host directory
  there.
- The scope name `whatsapp:full`.

### 1.2 Settings that must fit together

The defaults are placeholders. An installation with its own public
name must not be left half on those.

- `WHATTHEBRIDGE_CONNECTOR_ORIGIN` needs `WHATTHEBRIDGE_PUBLIC_ORIGIN`.
- `WHATTHEBRIDGE_OAUTH_ISSUER` and `WHATTHEBRIDGE_OAUTH_INTERNAL_URL` are two
  addresses of one issuer: both are set, or neither.
- With `WHATTHEBRIDGE_PUBLIC_ORIGIN` set, either `WHATTHEBRIDGE_OAUTH=off`, or
  the two issuer addresses set.

A single installation needs one public name: set
`WHATTHEBRIDGE_PUBLIC_ORIGIN` and `WHATTHEBRIDGE_OAUTH=off`. The connector links
then use the public origin too. The start line shows the addresses in
effect.

### 1.3 OAuth switched off

With `WHATTHEBRIDGE_OAUTH=off`:

- `/mcp` and the two addresses under
  `/.well-known/oauth-protected-resource` answer `404 not_found`, as
  any unknown path, with no `WWW-Authenticate` header. A challenge that
  names an issuer nobody runs would send an AI client to a dead
  address.
- `/healthz` reports `"keycloak": "disabled"`. The issuer is not asked
  and does not count against `healthy`.
- A connector key is then the only way into an account. So `/healthz`
  shows for each instance `"connector": "ok"` or `"missing"`. "ok"
  means: the connector file can be read, and the registry gives its
  subject this instance (what a request with the key must pass). An
  instance without that is not usable. `/readyz` does not look at
  connector files.
- Connector keys (`/c/<key>/mcp`, `/c/mcp`, `/c/<key>/setup`) and the
  QR pages work as before.

The issuer, internal URL and client ID settings are still checked
then (section 1.2), and have no other effect.

### 1.4 Things to know when the address or the scheme changes

- `/livez`, `/readyz` and `/healthz` need no sign-in. With
  `WHATTHEBRIDGE_LISTEN_HOST=0.0.0.0` everybody who reaches the port can
  read them. `/healthz` lists instance names and their state.
- `http://` is accepted for the public origin, for use inside a home
  network. Keys and messages then travel in clear text. Use `https://`
  for anything that crosses the internet.
- In the container, the health check asks the address of the two
  listen settings. Publish another outside port with Docker (`-p`)
  rather than by changing the port inside.

### 1.5 The start line

`gateway_started` is written when the Gateway listens, not before. It
now also has `host`, `publicOrigin`, `connectorOrigin`, `bridgeHost`,
`oauth` (`on` or `off`), `issuer` (with OAuth on), `state`
(`memory` or `directory`) and `pairingHelper` (`on` or `off`).

A refused start writes `gateway_start_refused` to the error output,
with `reason`: `unknown_variables` (and the names), `invalid_setting`
(and the variable with its rule), or `state_directory_unusable` (and
the error code).

### 1.6 No pairing helper

A bridge offers QR codes for about three minutes after it starts. An
installation with several accounts can run a helper on the host (not
published here) that reads the Gateway's log and starts a bridge anew
when a code is asked for and the bridge offers none. There the tool
`connect_whatsapp` gives a page, and the page says "Preparing the QR
code" until the code is there.

An installation without that helper would leave the person at that
page without end. With `WHATTHEBRIDGE_PAIRING_HELPER=off`, when the bridge
offers no code or cannot be reached:

- `connect_whatsapp` says so, and tells the assistant to ask the user
  to run `./setup.sh pair` in the directory `quickstart` on the
  machine that runs the Gateway, or to ask the person who runs it. It
  still gives the page.
- The QR page says "No QR code now" with the same step. It reloads
  itself and shows the code once the bridge offers one.
- A bridge that is starting cannot be reached for a few seconds, and
  gets the same two answers. So both also say: if the command has just
  been run, wait.
- The Gateway logs no `pairing_requested` event: nobody would read it.

While the bridge offers a code, and when WhatsApp is linked, the
answers are the same with and without the helper. The texts name the
command of `quickstart/`; an installation of another shape that sets
`off` gets the same texts.

Do not set `off` where the helper runs: the helper would then get no
request, and a person would be sent to a command that is not theirs.

## 2. The `whats_new` tool

A tool of the Gateway itself, not of the bridge. It answers "what
arrived since I last looked?" without the assistant having to remember
a time.

- The bridge already has `recent_messages(since)`. `whats_new` keeps
  the `since`: one **place** for each **reader** of each account.
- A reader is an assistant. The assistant passes its own name
  (`reader`, for example `claude`). Two assistants on one connector
  each keep their own place. Without a name the reader is `default`.
- The first look of a reader covers the last 24 hours.
- Each look moves the place, unless `peek` is true.
- No message is marked as read in WhatsApp. The place is the Gateway's
  own note.

Arguments: `reader`, `peek`, `repeat`, `include_from_me`, `limit` (1 to
500). Any other argument is refused. `null` counts as left out.

Who gets it: every account, at every permission level. It reads what
the lowest level (`core`) may read. It is listed only when the bridge
offers both `connection_status` and `recent_messages`; if one is
lacking, the log line `whats_new_not_offered` names it.

The bridge fields it relies on were read in the bridge source at
commit `cae6b92`: `connected` and `logged_in` (`internal/wa/client.go`);
`chats`, `total`, `truncated`, per chat `jid` and `messages` (oldest
first), per message `id` and `timestamp`
(`internal/mcpserver/recent.go`, `tools.go`). The bridge's default
limit is 200 and its maximum 500. When more messages match than the
limit, it returns the newest (`internal/store/store.go`).

### 2.1 The rule behind it

A message shown twice is a small fault. A message never shown is a
large one. Every choice below follows from that.

- **No look while the bridge is not connected to WhatsApp.** The tool
  asks `connection_status` first. Not connected or not logged in: the
  tool says so, reads nothing and does not move the place. An answer
  without the two fields is reported as "could not be checked", not as
  "not connected".
- **The place moves only after the bridge gave a list.** A bridge
  error, a bridge that is down, or an answer that is not the bridge's
  list of chats moves nothing.
- **A place is a time of WhatsApp, not of this host.** It is set 120
  seconds before the newest message the bridge returned. With no
  message it stays where it was. It never goes back. The clock of the
  host is used for the 24 hours of a first look, for finding readers
  that have not looked for long, and as an upper limit (next rule).
  A host clock that runs ahead or behind, or did for a time, hides
  nothing, as long as it is less than 24 hours ahead at a first look.
- **The 120 seconds.** A message that WhatsApp stamped earlier can
  reach the bridge later: by a moment in normal use, by longer when
  the bridge has just come back. The next look asks from the place
  again and so finds it. What a look has already shown from there is
  not shown again: the tool keeps a hash of each such message.
- **No place is ahead of the clock.** A message stamped later than
  the clock of the host is shown, and counts as "now" for the place.
  So one stamp from the future does not hide what WhatsApp stamps
  before it.
- **What was shown does not use up the limit.** The bridge is asked
  for as many more messages as this reader was shown at or after the
  place, and the answer is cut to the limit after those are left
  out.
- **A caller that has gone moves no place.** If the request was
  dropped before the answer was ready (a client that gives up waiting,
  for example), nothing is written, and the next call gets what that
  answer had.
- **`repeat: true`** starts where the last call started and shows
  everything again, also what was shown. For an answer that was sent
  and did not arrive.
- **Two looks at once** get the same answer. A slower look does not
  put the place back behind the one a quicker look wrote.
- **More than fits:** the bridge returns the newest messages and
  `truncated: true`. The tool names the exact `recent_messages` call
  for the older ones (`since` and `until`), in the text and in
  `older`. The place moves all the same: one place cannot stand for a
  gap.

Not covered:

- A message that reaches the bridge with a stamp more than 120 seconds
  older than the newest message of an earlier look, while the bridge
  reports itself connected. `recent_messages` with a time finds it.
- A first look with no message while the clock of the host is more
  than 24 hours ahead: the place then lies ahead of WhatsApp's time
  until that time passes it.
- A message with a stamp ahead of the true time while the clock of
  the host is also more than 2 minutes ahead. Either fault alone
  hides nothing; with both, nothing tells what the time is.
- An answer that was sent in full and lost on its way, when the
  assistant does not ask again with `repeat: true`.
- An edit of a message that was shown: it has the same id and is not
  shown again.

### 2.2 Readers

At most 16 readers for one account. A reader that did not look for 30
days gives up its slot when a new reader needs one. A look with `peek`
by a new reader needs no slot. When the last slot is taken between the
start of a look and its end, the look still answers and says that the
place was not kept.

The places belong to the person on the instance (the subject of the
registry entry): when an instance is given to another person, the
places of the one before are not theirs. Their entries stay in the
state file under their own key.

### 2.3 Where the places are kept

- With `WHATTHEBRIDGE_STATE_DIR`: in `whats-new.json` in that directory,
  mode 0600. It holds reader names, times and hashes (of the subject
  and of messages); no message content, no chat and no phone number.
  It is written to a file of its own name, flushed, and moved into
  place. A look that finds nothing new writes nothing, except once a
  day to note that the reader is still there. The places survive a
  restart.
- Mount the **directory**, not the file: the file is replaced, not
  written into. One Gateway process for one directory.
- The directory must exist and be writable by the user that runs the
  container (uid 19080 when the image runs as it was built;
  `quickstart/` runs it as your own user). The Gateway does not make
  it: a mistyped path must not become a new, empty directory beside
  the mounted one. The start check makes a small file in it and takes it
  away again; it does not touch the state file. A directory that
  cannot be used stops the start.
- A state file that is there and cannot be opened (no permission, a
  disk error) also stops the start. It is left as it is.
- Without the setting: in memory. After a restart each reader gets a
  first look (24 hours) again.
- If a save fails later (a full disk), the look still answers, says
  that the place could not be saved, and logs
  `whats_new_state_write_failed` with the error code.
- A state file that is not valid, or of another version, is moved to
  `whats-new.json.unreadable-<time>` and not used. Single bad entries
  are left out, the others kept, and the file as it was is copied to
  such a name. In both cases the Gateway logs
  `whats_new_state_unreadable`, and until the next restart (30 days
  at most) the first look of a reader without a place says that the
  saved places could not be read.

In the answer, `place_saved` is `true` (on disk), `false` (the write
failed) or `null` (nothing was written to disk: no move, or no state
directory).

### 2.4 Log lines

- `whats_new` (one for each look): `instance`, `reader`, `firstLook`,
  `repeated`, `placeMoved`, `truncated`, and `cancelled` when the
  caller had gone.
- `whats_new_refused` (a look that read nothing): `reason`, one of
  `invalid_arguments`, `too_many_readers`, `status_unreadable`,
  `not_connected`, `bridge_error`, `answer_unreadable`.
- `whats_new_not_offered`: the bridge lacks a tool that `whats_new`
  needs.
- `mcp_tool_execution_failed` with `tool: "whats_new"` and `error`
  when a bridge call failed.

None of them has message content, a chat or a phone number.

### 2.5 Why it is marked as a reading tool

The tool has `readOnlyHint: true`. It reads WhatsApp and changes
nothing there. What it writes is its own note of where the reader
stopped.

A client that trusts the hint may call the tool without asking the
user, send two calls at once, or give up waiting and call again. Two
calls at once get the same answer. A caller that gives up before the
answer is ready moves no place. What the rules do not cover is an
answer that was sent in full and then lost; `repeat: true` is for
that, and it needs the assistant to notice.

Without the hint, several assistants ask the user before every call,
which would defeat a tool made for "anything new?". This is a
judgement; it is one line in `src/whats-new.ts`.

## 3. Not built

Limits on sending (a daily cap on new conversations, an hourly cap on
messages) are not built. Sending stays as it was: the permission level
of the account, the bridge's own recipient allow-list and read-only
mode, and the Gateway's limit of requests per minute.
