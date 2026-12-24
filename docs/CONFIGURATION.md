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
- A reader is an assistant. Give each assistant its own link
  (section 6): its places are then its own, and it passes no name.
  On the first link of an account, the argument `reader` tells two
  readers apart. Without it the reader there is `default`.
- The first look of a reader covers the last 24 hours (on a named
  link it can start elsewhere, section 2.2).
- Each look moves the place, unless `peek` is true, the Gateway is
  settling (section 2.1.1), the caller had gone before the answer was
  ready, a new reader found no free slot, or the look was refused and
  read nothing. With no new message the place stays where it is.
- `whats_new` marks no message as read in WhatsApp. (At the level
  `full` an assistant has the bridge's tool `mark_read`, which can.)
  The place is the Gateway's own note.

The words an assistant reads in the tool list go by the link of the
request:

- **First link and OAuth sign-in:** as before named links. The tool
  asks the assistant to pass its own name as `reader`. Its answers are
  as before too.
- **Named link:** the tool says to leave `reader` out, and to pass it
  only when the user gave a name for a separate place, for example a
  scheduled task.

For an assistant of its own, make a named link (section 6).

Arguments: `reader`, `peek`, `repeat`, `include_from_me`, `limit` (1 to
500). Any other argument is refused. `null` counts as left out.

Who gets it: every account, at every permission level. It reads what
the lowest level (`core`) may read. It is listed only when the bridge
offers both `connection_status` and `recent_messages`; if one is
lacking, the log line `whats_new_not_offered` names it.

The bridge fields it relies on were read in the bridge source at
commit `cae6b92` and compared again at `76c55b1`: `connected` and `logged_in` (`internal/wa/client.go`);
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
  out. The hash of a message before the place is dropped: no later
  look asks for it.
- **A call that is closed before its answer is ready moves no
  place.** If the HTTP request of the look itself is closed while the
  Gateway still waits for the bridge, nothing is written, and the next
  call gets what that answer had. That is the only way the Gateway
  learns that a caller has gone. It is **not** guaranteed when:
  - the client cancels with `notifications/cancelled`, sent as a
    request of its own, and leaves the look's request open: the
    Gateway keeps no track of requests across one another, and the
    place moves;
  - the answer is ready, or sent, before the client gives up;
  - a proxy or tunnel between them keeps its request to the Gateway
    open after the client has gone (which ones do: not verified);
  - the client gets the whole answer and cuts it itself (a limit on
    the size of a tool result): the place has moved past messages the
    assistant never saw. The list is in the answer twice, as text and
    as structured content, and holds 200 messages unless `limit` says
    otherwise. Client limits have not been measured.

  In all these cases `repeat: true` is the recovery; for an answer
  that was too large, with a smaller `limit` (for example 50) and
  then the call named for the older ones.
- **`repeat: true`** goes back over at least the last look that showed
  new messages, and shows again what was shown. For an answer that was
  sent and did not arrive. Where the reader has two starting points it
  reaches the look before as well, and then a lost answer still comes
  back after a retry that showed something new. The answer of a repeat
  says which of the two it did. One answer holds `limit` messages at
  most: a repeat with more says that it is cut and claims neither, and
  names the call for the older ones. A look that
  finds nothing new, a repeat, a peek and a look whose caller had gone
  leave the starting point where it is. After **two** looks with new
  messages that followed the lost one, it may not come back in full:
  use `recent_messages` with a time.
  - The state file keeps two times for it, `previous` and `before`
    (the value `previous` had before it last moved on). Two looks from
    the same start leave `before` alone, so repeat then goes further.
  - There is no `before` for a reader saved by an earlier version, or
    one with no later start than its first: until a look with new
    messages from a later start, repeat starts at `previous`, which
    may reach no look before the last one.
- **Two looks at once** get the same answer. A slower look does not
  put the place back behind the one a quicker look wrote.
- **More than fits:** the bridge returns the newest messages and
  `truncated: true`. The tool names the exact `recent_messages` call
  for the older ones (`since`, `until`, `limit` 500, and
  `include_from_me` when the look used it), in the text and in
  `older`. The bridge's `until` is exclusive and a stamp is a whole
  second. So `until` is one second after the oldest new message of
  the answer. When the Gateway left nothing out and only the bridge
  cut, it is one second after the oldest message the bridge returned,
  which may be one that was shown before and is not in this answer.
  It is always after `since`. A few messages may come again. The text
  also says how to go on while that call answers `truncated: true`:
  the same call with an earlier `until`. Of one second with more than
  500 messages, only part can be had this way; `list_messages` has the
  rest. The place moves all the same: one place cannot stand for a
  gap.

Not covered:

- A caller that gave up in one of the ways above that the Gateway
  does not see, and does not ask again with `repeat: true`.
- A message that reaches the bridge with a stamp before the reader's
  place (that is 120 seconds before the newest message of the look
  that set the place). This holds while the Gateway is settling too:
  the place does not move on then, and nothing behind it is asked
  for. `recent_messages` with a time finds it.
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

#### 2.1.1 Settling: the place is held for a while

After a sleep of the machine, a restart of the bridge or a new link,
WhatsApp hands over what waited, and the newest message can come
first. If the place moved then, an older message that comes a moment
later would be behind it and never shown. So:

- The Gateway is **settling** for **10 minutes** after it started. A
  start is not trouble a look saw: the 10 minutes run from the start
  whether anybody looks or not.
- A look that finds WhatsApp not connected, cannot read the status, or
  gets an error from the bridge (also no answer at all) marks the
  account. It is settling until a **good look**, and for 10 minutes
  from that one, however long the trouble lasted. A good look is one
  that got the bridge's list of messages, also a `peek` or a cancelled
  one (which still write nothing). Trouble seen again marks it again.
- The mark and the time are kept per account, in memory only. The 10
  minutes are measured on a clock that only goes forward, so setting
  the clock of the host moves no end. That clock can stand still while
  the machine sleeps: the place is then held longer.
- A look answers as usual. The place does **not** move. What was shown
  is noted, so the next look does not show it again. A message that
  came late is found by the next look when its stamp is at or after
  the held place; one stamped before it is not (below, "Not
  covered").
- The answer says that older messages can still arrive, and why the
  place is held: the server was started, an earlier look found
  WhatsApp not connected, or an earlier look could get no answer from
  the bridge. It has `settling: true` (`place_moved: false`).
  `repeat` works as always. A cut answer then calls its messages the
  newest "of those you were not shown yet".
- The first look that is not settling moves the place as usual.
- Every first look of a reader also says that after a fresh link older
  chats may still be loading. Such a reader's place is set by that
  look: `recent_messages` with a time finds what is older than it.

Bounds and costs:

- While the place is held, everything since it stays in the window.
  The bridge gives at most 500 messages: with more, the answer says
  `truncated: true` and names the call for the older ones, also when
  the newest were all shown before. The Gateway notes at most 1000
  hashes of shown messages; past that the oldest notes are dropped, so
  a message can be shown again. Neither skips anything without a word.
- A Gateway that is restarted again and again, more often than every
  10 minutes, holds the places all that time. Each look still shows
  what is new. The cost is the two bounds above: after 500 messages
  every answer says `truncated`.

Not covered by this:

- A message stamped before the place that is held. Settling keeps the
  place from moving on; it does not move it back.
- Trouble that no look saw while it lasted: a sleep or a network drop
  between two looks, with no restart of the Gateway.
- The 10 minutes after trouble count from the first good look, not
  from the moment WhatsApp was back, which the bridge does not say.
- A backlog that takes longer than 10 minutes to arrive.
- A restart of the Gateway forgets the mark: from then the 10 minutes
  of the start apply, also when the trouble goes on and no look sees
  it.

**Not measured.** Only a real bridge can settle these, and none was
used:

- the order and delay of the backlog after a sleep, after a stop of
  the container and after a network drop;
- whether `connected` turns true before the backlog is complete, and
  so whether a good look can come before the backlog has begun;
- whether 10 minutes from the first good look are enough for the
  backlog after a long outage, and whether the bridge answers with an
  error or "not connected" at all while it catches up;
- how long the first history sync goes on inserting messages of the
  last 24 hours;
- whether 120 seconds (the margin above) is right in steady use.

### 2.2 Readers

The first link of an account: at most 16 readers. A reader that did
not look for 30 days gives up its slot when a new reader needs one. A look with `peek`
by a new reader needs no slot. When the last slot is taken between the
start of a look and its end, the look still answers and says that the
place was not kept.

The places belong to the person on the instance (the subject of the
registry entry): when an instance is given to another person, the
places of the one before are not theirs. Their entries stay in the
state file under their own key.

A named link (section 6) has readers of its own:

- Without `reader`, the reader is the name of the link. The same name
  passed as `reader` is the same place.
- Another name is a separate place inside that link, for example for
  a scheduled task. It cannot read or move a place of another link.
- At most 4 readers on one link: its own and 3 more. The place of its
  own reader is always free for it, and it is given up to nobody. One
  of the 3 others that did not look for 30 days gives up its place
  when a new one needs it. A fifth is refused with the list of names.
- A reader that gave up its place that way and comes back starts where
  a new one starts (below), not where it stopped. The answer says so:
  messages in between are not shown there, and `recent_messages` with a
  time has them.
- A reader that `forget` took away (section 2.6) starts 24 hours
  back, as a new one with nothing to go on.
- Any other reader with no place on the link starts where the reader
  of the same name stood on the first link, when there is one. So a link
  named `claude` goes on where the old reader `claude` stopped.
  Another reader than the link's own also has the link's own place to
  start from. With both, the earlier one is taken. With neither, the
  look covers 24 hours. The answer says which.
- The answer to the first look of such another reader names the link
  and the readers that have a place.
- The rule about the first link's reader holds only while the reader
  has no place on the named link. After that the link's place counts.
- A link added under a name that was used before goes on from where
  that name stopped. To start fresh, delete the places first
  (section 2.6), or take a new name.

A new reader on the first link starts at 24 hours, as before.

### 2.3 Where the places are kept

- With `WHATTHEBRIDGE_STATE_DIR`: in `whats-new.json` in that directory,
  mode 0600. The places of a named link stand under the account's key,
  `_` and the name of the link. Which readers of a named link gave up
  their place is kept too (`givenUp`; a version from before named links
  reads the file and leaves it out when it writes). A reader of a
  named link that `forget` took away stands as an entry with
  `"reset": true` and a place 24 hours before the reset, until it
  looks again. An earlier version does not know the field: it takes
  the entry as a place, so that reader starts 24 hours before the
  reset there, which shows more and skips nothing, and the field is
  gone when it writes. The file holds reader and link names,
  times and hashes (of the subject
  and of messages, each message hash with the time of its message); no
  message content, no chat and no phone number. A hash can be without
  a message time in three cases: the file was written by an earlier
  version; this version was rolled back and the earlier one wrote the
  file again (it keeps no times); or the list of times in the file
  does not fit its hashes (it is then not used). Such a hash counts as
  no later than 120 seconds after the saved place, or the time of that
  look if that is later. It is dropped when the place has passed that,
  or takes the time of its message when an answer holds the message.
  So one exception to "shown once": a message stamped later than that
  estimate (ahead of the server's clock), already shown, and not in an
  answer before the place passes the estimate, can be shown once more.
  No message is skipped by this: a dropped hash can only let a message
  appear again. An earlier version reads the newer file and keeps the
  places.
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
  `repeated`, `placeMoved`, `truncated`, `settling` while the place is
  held, and `cancelled` when the caller had gone. The lines of a request by a named link also have
  `link`, from the moment its account is known.
- `whats_new_refused` (a look that read nothing): `reason`, one of
  `invalid_arguments`, `too_many_readers`, `status_unreadable`,
  `not_connected`, `bridge_error`, `answer_unreadable`.
- `whats_new_not_offered`: the bridge lacks a tool that `whats_new`
  needs.
- `mcp_tool_execution_failed` with `tool: "whats_new"` and `error`
  when a bridge call failed.

None of them has message content, a chat or a phone number.

### 2.5 Why it is marked as a reading tool

The tool has `readOnlyHint: true`, although a look moves the reader's
place. The reasons:

- It changes nothing in WhatsApp. The place is the Gateway's own
  bookkeeping.
- A retry is mostly recoverable with `repeat: true` (the limit of
  that is below).
- A client that asks the person to confirm every "what is new?" call
  would defeat the tool.

What a client that trusts the hint may do, and what happens then:

- **Call without asking.** Also a call with another assistant's reader
  name, for example through words hidden in a message: that reader's
  place moves, and repeat goes back one or two starts only.
- **Send two calls at once.** Both get the same answer.
- **Send the call again by itself** (an automatic retry after a
  time-out, for example). If the first request is closed before its
  answer is ready, the retry is as good as the first. If the first
  call had moved the place, the retry gets only what came since.
  `repeat: true` still returns the lost answer. When the retry showed
  new messages, it does so for a reader with two starting points
  (section 2.1). After two retries that each showed something new, or
  one retry for a reader with one starting point, the lost answer may
  be had only with `recent_messages` and a time.

`idempotentHint` is false for this reason. It is one line in
`src/whats-new.ts` for a client owner who wants every call confirmed.

### 2.6 The list of the readers, and the reset

The image has a command for the state directory, with the setting the
Gateway uses (`WHATTHEBRIDGE_STATE_DIR`):

```sh
node dist/readers-cli.js list
node dist/readers-cli.js forget <link> [<reader>]
```

- `list` prints link, reader, place and last look (UTC). It writes
  nothing and can run beside the Gateway. It prints no hash. A state
  file it cannot read is left as it is, said, with exit status 1.
- The link `default` is the first link of an account, and the OAuth
  sign-in of the same account: they share their places. A named link
  has its own name. When the state file holds several accounts, the
  account stands in front: the instance and six signs made from the
  account's key in the file (`personal.3f9a1c:default`). A name
  depends on its own account only, so it means the same after other
  places were removed. The long form is taken also when there is one
  account. `forget` takes the names as `list` prints them; a name that
  matches nothing changes nothing.
- A link is lower case letters, digits, `-`, `.` and `:`; a reader is
  1 to 32 letters, digits, `-` or `_`, in any case of letters.
- `forget` removes one reader of a link, or all its readers, with one
  write. The next look of a removed reader is a first look of the last
  24 hours, also on a named link (it does not go on from a reader of
  the first link). What came before is not shown by it.
- **The Gateway must be stopped for `forget`.** A running one holds
  the places in memory and writes them back. The command refuses when
  a Gateway answers at the listen address of its own settings (so:
  run inside the Gateway's container). It cannot see a Gateway in
  another container: stopping it first is the guard.
- Exit status: 0 done; 1 refused or failed, nothing written; 2 wrong
  words, nothing written.

In `quickstart/`, `./setup.sh readers` and `./setup.sh readers forget`
do this. The second one:

- refuses a Gateway that is paused (it would write the places back
  when it goes on) or restarting, and says what to do. When Docker
  cannot say the state, nothing is done;
- stops a running Gateway, and starts it again, also when something
  fails or on Ctrl-C. A Gateway that was not running is left so;
- waits for the started Gateway to answer (15 tries) and says when it
  does not;
- after the restart every place is held for 10 minutes (section
  2.1.1).

A command that was killed, or cut off by a restart of the machine,
leaves its lock, and can leave the Gateway stopped: the next command
says how to start it.

## 3. Not built

Limits on sending (a daily cap on new conversations, an hourly cap on
messages) are not built. Sending stays as it was: the permission level
of the account, the bridge's own recipient allow-list and read-only
mode, and the Gateway's limit of requests per minute.

## 4. Requests: the key first, then the limit

- **The key or the sign-in is checked before the body is read.** A
  request without a valid one is answered at once, and the Gateway
  reads none of its body. (The HTTP server keeps a small receive
  buffer, and may receive and throw away what the caller goes on
  sending.)
- **The largest body** of an accepted caller is 32 MB (`send_media`
  with the file in the call). A larger one gets 413.
- **120 per minute for each account.** Each HTTP request counts at
  least one. In a JSON-RPC batch, each request in it (a message with
  a method and an id, and any `tools/call`) counts one: a batch of 50
  calls counts 50. A batch that does not fit in what is left is
  refused as a whole with 429 and `Retry-After: 60`, and nothing in it
  runs. The refused request itself counts one. A batch of more than
  100 messages is one the MCP library does not take: it counts one,
  runs nothing and gets 400. This is the same limit as before; there
  is no separate limit on sending.

## 5. When the bridge cannot be reached

- `tools/list` of an account that pairs through the assistant still
  succeeds, with `connect_whatsapp` alone; its description says why.
  For the owner's account the list fails. The log line
  `mcp_tools_list_failed` has `error` and, when there is one, `cause`
  (for example `ECONNREFUSED`).
- `connect_whatsapp` says that the bridge cannot be reached.
- A reading tool that fails says that nothing in WhatsApp was changed
  and that it can be tried again. A tool of the level `full` that
  fails says that the outcome may be unknown and not to retry by
  itself. Both log `mcp_tool_execution_failed` with `tool` and
  `error`, and, when the error has them, `status` (the HTTP status of
  the bridge's answer, for example 401 for a wrong token) and `cause`
  (a network code like `ECONNREFUSED`, a code of the SDK, or `rpc_`
  and the number of a JSON-RPC error). An answer of the bridge that is
  not JSON gives `error` alone. `mcp_tools_list_failed` has the same
  fields.
- When `connect_whatsapp` or the set-up page cannot tell the state of
  a bridge, `bridge_state_unknown` says why, with the same fields.
  No key, token or message text is logged.

## 6. Named links: one for each assistant

An account has its first link (the connector file of its instance,
`<instance>.connector`). It can have up to 8 more links, each with its
own key, level and name. In the single installation of `quickstart/`,
`./setup.sh link` makes them (see `quickstart/README.md`, section 7).

### 6.1 The links file

`<instance>.links`, beside the connector file. No setting: without the
file there are no named links. `#` lines and blank lines are skipped.
Every other line is exactly, with one space between:

```
<name> <core|extended|full> <SHA-256 of the key> <time issued> <account subject>
```

- The name: 1 to 24 lower case letters, digits or hyphens, not
  starting with a hyphen. Not `default`, `core`, `extended`, `full`
  or `all`.
- The file is taken whole or not at all. A bad line, a name or a hash
  twice, more than 8 links, more than 8 KiB or a NUL byte refuses it.
  A blank line holds spaces, tabs and carriage returns only: a line
  with a no-break space or a byte order mark is a bad line. Lines may
  end with CR LF.
- Then the instance has no named links. Its first link works as before.
  The Gateway logs `links_file_refused` with `instance`, `reason` and
  `line` (or, for a file that cannot be read, `error` and `cause`). It
  writes the line once, again when the file or the fault changes, and
  again if the fault comes back after the file was in order: not once
  for each request. No hash is logged.
- It is read at every request. A change needs no restart.
- The time issued is not checked against the clock: a time far ahead
  is after any `revokedBefore`. A FIFO in the place of a file blocks
  the read. Both are not guarded against, on purpose: each needs write
  access to the secrets directory, which already gives everything that
  these would give.
- A connector file that cannot be read or is not valid is logged the
  same way: `connector_file_refused`, with `instance` and `reason`
  (`invalid_content`, or `read_failed` with `error` and `cause`). That
  instance then has no first link. `/healthz` shows it as
  `"connector": "missing"` (with OAuth off) and logs nothing.
- A version of the Gateway from before named links does not read the
  file. After a roll-back the named links answer 404 and the first
  link works.

`./setup.sh` lets one writing command run at a time (the directory
`quickstart/.setup.lock`). A second one is refused and changes
nothing. A command killed by force leaves the lock; the next one says
how to remove it.

### 6.2 What a named link may do

The lower of the level of the account (the registry) and the level of
the link. A link can never do more than its account. A disabled
account and `revokedBefore` close all its links. A link's line must
name the subject of the account of its instance, or it is refused.

The limits of section 4 stay per account: all links share them.

**No pairing through a named link.** `connect_whatsapp` through a
named link says whether WhatsApp is connected. When it is not, it
makes no QR page and asks for no code: it says that the owner links
with `./setup.sh pair` or through the first link. The set-up page of a
named link says the same. The first link is as before.

**A QR page ends with its key.** The page of a pairing link answers
404 as soon as the connector key that asked for it no longer opens the
account: after `new-key`, `link revoke default`, a removed connector
file, a disabled account or a cut-off.

A named key works in the same three places as the first one:
`/c/<key>/mcp`, `/c/mcp` with the key in a header, and
`/c/<key>/setup`. The set-up page of a named link shows its name and
level. It names no other link.
