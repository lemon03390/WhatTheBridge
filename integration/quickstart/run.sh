#!/bin/sh
# Rehearsal of the single installation (quickstart/) with real
# containers, as its user runs it: set up, start, link, connect an
# assistant, replace the key, restart.
#
#   sh integration/quickstart/run.sh
#
# The Gateway is built from this checkout. The WhatsApp bridge is the
# synthetic one (integration/mock-bridge.mjs): no WhatsApp account, no
# real data, no download of the real bridge. What this cannot show: the
# real bridge, its QR code in the terminal, a real phone, a real
# assistant.
#
# It works in a scratch directory, with copies of setup.sh and
# compose.yaml, and removes what it made. It needs Docker with Compose,
# curl and python3 on this machine.

set -u

REPO=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
PORT=${QUICKSTART_TEST_PORT:-18997}
ORIGIN=http://localhost:$PORT
PROJECT=quickstart-rehearsal-$$
NODE_IMAGE=$(sed -n 's/^ARG BUILD_BASE=//p' "$REPO/Dockerfile")
T=$(mktemp -d "${TMPDIR:-/tmp}/quickstart-rehearsal.XXXXXX")
FAILED=0

say() { printf '%s\n' "$*"; }
ok() { say "ok    $*"; }
bad() { say "FAIL  $*"; FAILED=$((FAILED + 1)); }

# check <what> <actual> <expected>
check() {
    if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: got '$2', expected '$3'"; fi
}

# The project is named by the environment, so that "docker compose" as
# setup.sh itself calls it (in its own directory, with no options)
# works on the containers of this rehearsal.
export COMPOSE_PROJECT_NAME="$PROJECT"
export COMPOSE_FILE=compose.yaml:rehearsal.yaml

compose() {
    (cd "$T" && docker compose "$@")
}

PAIR_PID=

cleanup() {
    [ -z "$PAIR_PID" ] || kill "$PAIR_PID" > /dev/null 2>&1
    compose down --volumes --remove-orphans > /dev/null 2>&1
    docker image rm local/whatthebridge-gateway:quickstart-rehearsal > /dev/null 2>&1
    rm -rf "$T"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# yes when the number is one or more.
some() { sed 's/^[1-9][0-9]*$/yes/'; }

tool_names() { # key
    rpc "$1" '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' |
        field '" ".join(sorted(t["name"] for t in d["result"]["tools"]))'
}

has_tool() { # names tool
    case " $1 " in *" $2 "*) echo yes ;; *) echo no ;; esac
}

# One JSON-RPC call to the Gateway with a key; prints the result as
# one line of JSON (the "data:" line of an event stream, or the body).
rpc() { # key body
    curl -sS -m 30 -X POST "$ORIGIN/c/$1/mcp" \
        -H 'Content-Type: application/json' \
        -H 'Accept: application/json, text/event-stream' -d "$2" |
        python3 -c '
import json, re, sys
raw = sys.stdin.read()
found = re.search(r"^data: (.*)$", raw, re.M)
print(json.dumps(json.loads(found.group(1) if found else raw)))'
}

call() { # key tool arguments-json
    rpc "$1" "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$2\",\"arguments\":$3}}"
}

field() { # python expression over d (the parsed line)
    python3 -c "
import json, sys
d = json.loads(sys.stdin.read())
print($1)"
}

status() { # path
    curl -sS -m 15 -o /dev/null -w '%{http_code}' "$ORIGIN$1"
}

# Waits until the Gateway listens. A refused connection is what is
# waited for here, so it is not printed.
wait_live() {
    i=0
    until [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$ORIGIN/livez")" = 200 ] ||
        [ $i -ge 60 ]; do
        i=$((i + 1))
        sleep 1
    done
}

say "== 1. set up"
cp "$REPO/quickstart/setup.sh" "$REPO/quickstart/compose.yaml" "$T/"
(cd "$T" && sh ./setup.sh init "$ORIGIN" > "$T/init.out" 2> "$T/init.err")
check "setup.sh init" "$?" 0
KEY=$(sed -n "s#^ *$ORIGIN/c/\([^/]*\)/mcp\$#\1#p" "$T/init.out" | head -1)
check "a key of 43 signs was printed" "${#KEY}" 43
check "the set-up left no work directory behind" \
    "$(find "$T" -maxdepth 1 -name '.setup.*' | wc -l | tr -d ' ')" 0

# The port of the rehearsal, and the synthetic bridge in place of the
# real one. Everything else is the file the user gets.
sed "s#^GATEWAY_LISTEN=.*#GATEWAY_LISTEN=127.0.0.1:$PORT#" "$T/.env" > "$T/.env.new" &&
    mv "$T/.env.new" "$T/.env"

cat > "$T/rehearsal.yaml" <<EOF
services:
  bridge:
    build: !reset null
    image: $NODE_IMAGE
    command: ["node", "/app/mock-bridge.mjs"]
    environment:
      # "pairing" on /healthz until linked, as the real bridge.
      MOCK_BRIDGE_REAL_HEALTH: "1"
    volumes:
      - $REPO/integration/mock-bridge.mjs:/app/mock-bridge.mjs:ro
  gateway:
    build:
      context: $REPO
    image: local/whatthebridge-gateway:quickstart-rehearsal
EOF

say "== 2. start (builds the Gateway; several minutes the first time)"
compose up -d --build > "$T/up.log" 2>&1
check "docker compose up" "$?" 0

if [ "$FAILED" -ne 0 ]; then
    say "The start failed: the rest is not run. The end of its output:"
    tail -40 "$T/up.log" | cut -c1-300
    exit 1
fi

wait_live
check "the Gateway answers /livez" "$(status /livez)" 200

STARTED=$(compose logs gateway 2> /dev/null | grep -o '{"event":"gateway_started".*' | tail -1)
check "start line: OAuth off" "$(printf '%s' "$STARTED" | field 'd["oauth"]')" off
check "start line: public address" "$(printf '%s' "$STARTED" | field 'd["publicOrigin"]')" "$ORIGIN"
check "start line: links use the same address" "$(printf '%s' "$STARTED" | field 'd["connectorOrigin"]')" "$ORIGIN"
check "start line: places on disk" "$(printf '%s' "$STARTED" | field 'd["state"]')" directory
check "start line: one account" "$(printf '%s' "$STARTED" | field 'd["registeredAccounts"]')" 1
check "start line: no pairing helper" "$(printf '%s' "$STARTED" | field 'd["pairingHelper"]')" off
check "the Gateway runs as the user of this machine" \
    "$(docker inspect "$(compose ps -q gateway)" --format '{{.Config.User}}')" "$(id -u):$(id -g)"
check "the bridge port is not published" \
    "$(docker inspect "$(compose ps -q bridge)" --format '{{len .NetworkSettings.Ports}}')" 0
check "the Gateway is published on this machine only" \
    "$(docker inspect "$(compose ps -q gateway)" --format '{{(index (index .NetworkSettings.Ports "18080/tcp") 0).HostIp}}')" 127.0.0.1
check "the Gateway's process has this user's numbers" \
    "$(compose exec -T gateway node -e 'console.log(process.getuid() + ":" + process.getgid())' 2>&1)" "$(id -u):$(id -g)"
check "the bridge's process has this user's numbers" \
    "$(compose exec -T bridge node -e 'console.log(process.getuid() + ":" + process.getgid())' 2>&1)" "$(id -u):$(id -g)"
compose exec -T bridge node -e 'require("fs").writeFileSync("/data/probe", "x")' > "$T/probe.out" 2>&1
check "the bridge's user can write its data directory" "$?" 0
check "what it wrote is this user's file on this machine" \
    "$(ls -ln "$T/data/bridge/probe" 2> /dev/null | awk '{print $3}')" "$(id -u)"

say "== 3. before WhatsApp is linked"
HEALTH=$(curl -sS -m 15 "$ORIGIN/healthz")
check "/healthz: the account is not usable yet" "$(printf '%s' "$HEALTH" | field 'd["usableInstances"]')" "[]"
check "no OAuth: /mcp is an unknown path" "$(status /mcp)" 404
check "a wrong key opens nothing" "$(status "/c/$(printf '%s' "$KEY" | tr 'A-Za-z0-9' 'B-ZAb-za1-90')/setup")" 404
check "the set-up page of the key" "$(status "/c/$KEY/setup")" 200
curl -sS -m 15 "$ORIGIN/c/$KEY/setup" > "$T/page.html"
check "the page names this installation's address" \
    "$(grep -c "$ORIGIN/c/$KEY/mcp" "$T/page.html" | some)" yes
check "the page names no other host" "$(grep -c 'gateway\.example' "$T/page.html")" 0

# setup.sh pair, as its user runs it before the first link: it makes
# the bridge anew and then shows the bridge's log until it is stopped.
BRIDGE_BEFORE=$(compose ps -q bridge)
(cd "$T" && exec sh ./setup.sh pair > "$T/pair.out" 2>&1) &
PAIR_PID=$!
i=0
until { BRIDGE_NOW=$(compose ps -q bridge 2> /dev/null) && [ -n "$BRIDGE_NOW" ] &&
    [ "$BRIDGE_NOW" != "$BRIDGE_BEFORE" ] && grep -q 'Link a device' "$T/pair.out"; } ||
    [ $i -ge 60 ]; do
    i=$((i + 1))
    sleep 1
done
sleep 2
kill -0 "$PAIR_PID" > /dev/null 2>&1
check "setup.sh pair, not linked: it stays to show the bridge's log" "$?" 0
kill "$PAIR_PID" > /dev/null 2>&1
wait "$PAIR_PID" 2> /dev/null
PAIR_PID=
check "setup.sh pair, not linked: the bridge was made anew" \
    "$([ -n "$BRIDGE_NOW" ] && [ "$BRIDGE_NOW" != "$BRIDGE_BEFORE" ] && echo yes)" yes
check "setup.sh pair, not linked: it says what to do on the phone" \
    "$(grep -c 'Link a device' "$T/pair.out" | some)" yes
check "the Gateway was left running" "$(status /livez)" 200

TOOLS=$(tool_names "$KEY")
check "the assistant sees connect_whatsapp" "$(has_tool "$TOOLS" connect_whatsapp)" yes
check "the assistant sees whats_new" "$(has_tool "$TOOLS" whats_new)" yes

LOOK=$(call "$KEY" whats_new '{"reader":"rehearsal"}')
check "whats_new while not linked: refused, said so" \
    "$(printf '%s' "$LOOK" | field 'd["result"].get("isError") and "not connected" in d["result"]["content"][0]["text"]')" True

CONNECT=$(call "$KEY" connect_whatsapp '{}')
[ -z "${QUICKSTART_TEST_DEBUG:-}" ] || printf 'connect_whatsapp answered: %s\n' "$CONNECT" | cut -c1-600
QR=$(printf '%s' "$CONNECT" | field 'd["result"]["content"][0]["text"]' | grep -o "$ORIGIN/qr/[A-Za-z0-9_-]*" | head -1)
check "connect_whatsapp gives a QR page on this address" "$(printf '%s' "$QR" | cut -c1-$((${#ORIGIN} + 4)))" "$ORIGIN/qr/"
check "the QR page opens" "$(curl -sS -m 15 -o "$T/qr.html" -w '%{http_code}' "$QR")" 200
check "the QR page shows a code" "$(grep -c 'data:image/png;base64,' "$T/qr.html" | some)" yes

# A bridge that offers no code. (The synthetic bridge offers one
# without end, so it is stopped: the Gateway cannot reach it, which
# gets the same answer as a bridge whose codes ended.)
compose stop bridge > /dev/null 2>&1
NOCODE=$(call "$KEY" connect_whatsapp '{}')
NOCODE_TEXT=$(printf '%s' "$NOCODE" | field 'd["result"]["content"][0]["text"]')
check "no code: connect_whatsapp names the command" \
    "$(printf '%s' "$NOCODE_TEXT" | grep -c -F './setup.sh pair' | some)" yes
check "no code: connect_whatsapp does not say the page will get one by itself" \
    "$(printf '%s' "$NOCODE_TEXT" | grep -c -F 'The page updates by itself')" 0
QR2=$(printf '%s' "$NOCODE_TEXT" | grep -o "$ORIGIN/qr/[A-Za-z0-9_-]*" | head -1)
curl -sS -m 15 "$QR2" > "$T/nocode.html"
check "no code: the QR page says so" "$(grep -c -F 'No QR code now' "$T/nocode.html" | some)" yes
check "no code: the QR page names the command" "$(grep -c -F './setup.sh pair' "$T/nocode.html" | some)" yes
check "no code: the QR page does not say it prepares one" "$(grep -c 'Preparing the QR code' "$T/nocode.html")" 0
compose start bridge > /dev/null 2>&1
i=0
until curl -sS -m 15 "$QR2" 2> /dev/null | grep -q 'data:image/png;base64,' || [ $i -ge 30 ]; do
    i=$((i + 1))
    sleep 1
done
check "the bridge offers a code again: the same page shows it" \
    "$(curl -sS -m 15 "$QR2" | grep -c 'data:image/png;base64,' | some)" yes

say "== 4. link (synthetic: in place of the scan with a phone)"
# The bridge has its token in its own environment.
compose exec -T bridge node -e '
fetch("http://127.0.0.1:18101/__link", {
  method: "POST",
  headers: { Authorization: "Bearer " + process.env.WHATSAPP_MCP_TOKEN },
  body: JSON.stringify({ jid: "10000000001@s.whatsapp.net" })
}).then(r => r.text()).then(t => console.log(t))' > "$T/link.out" 2>&1
check "the synthetic bridge is linked" "$(cat "$T/link.out")" '{"ok":true}'

HEALTH=$(curl -sS -m 15 "$ORIGIN/healthz")
check "/healthz: ok" "$(printf '%s' "$HEALTH" | field 'd["status"]')" ok
check "/healthz: the account is usable" "$(printf '%s' "$HEALTH" | field 'd["usableInstances"]')" "['friend-a']"
check "/healthz: its key file counts" "$(printf '%s' "$HEALTH" | field 'd["instances"][0]["connector"]')" ok
check "/healthz: no issuer is asked" "$(printf '%s' "$HEALTH" | field 'd["keycloak"]')" disabled
check "the QR page says linked" "$(curl -sS -m 15 "$QR" | grep -c 'WhatsApp is connected' | some)" yes

# It must end by itself. If it does not (it took WhatsApp for not
# linked and shows the log), it is stopped after a minute.
BRIDGE_BEFORE=$(compose ps -q bridge)
(cd "$T" && exec sh ./setup.sh pair > "$T/pair2.out" 2>&1) &
PAIR_PID=$!
i=0
while kill -0 "$PAIR_PID" > /dev/null 2>&1 && [ $i -lt 60 ]; do
    i=$((i + 1))
    sleep 1
done
if kill -0 "$PAIR_PID" > /dev/null 2>&1; then
    kill "$PAIR_PID" > /dev/null 2>&1
    wait "$PAIR_PID" 2> /dev/null
    bad "setup.sh pair, linked: it did not end by itself"
else
    wait "$PAIR_PID"
    check "setup.sh pair, linked: it ends by itself" "$?" 0
fi
PAIR_PID=
check "setup.sh pair, linked: it says so" "$(grep -c 'linked already' "$T/pair2.out" | some)" yes
check "setup.sh pair, linked: the bridge was left alone" "$(compose ps -q bridge)" "$BRIDGE_BEFORE"

say "== 5. the assistant reads"
LOOK=$(call "$KEY" whats_new '{"reader":"rehearsal"}')
check "whats_new: a first look" "$(printf '%s' "$LOOK" | field 'd["result"]["structuredContent"]["first_look"]')" True
check "whats_new: the place is on disk" "$(printf '%s' "$LOOK" | field 'd["result"]["structuredContent"]["place_saved"]')" True
check "the state file is this user's, for nobody else" \
    "$(ls -l "$T/data/state/whats-new.json" | cut -c1-10)" "-rw-------"
check "the state file holds no message text" "$(grep -c 'private message' "$T/data/state/whats-new.json")" 0
CHATS=$(call "$KEY" list_chats '{}')
check "a bridge tool answers through the Gateway" "$(printf '%s' "$CHATS" | field 'd["result"].get("isError", False)')" False

say "== 6. the level"
check "init with no level: no sending" "$(has_tool "$(tool_names "$KEY")" send_message)" no
(cd "$T" && sh ./setup.sh level full > /dev/null 2>&1)
check "level full: the assistant can send" "$(has_tool "$(tool_names "$KEY")" send_message)" yes
(cd "$T" && sh ./setup.sh level core > "$T/level.out" 2>&1)
check "setup.sh level core" "$?" 0
TOOLS=$(tool_names "$KEY")
check "level core, with no restart: no sending" "$(has_tool "$TOOLS" send_message)" no
check "level core: reading stays" "$(has_tool "$TOOLS" list_chats)" yes
check "level core: whats_new stays" "$(has_tool "$TOOLS" whats_new)" yes
SEND=$(call "$KEY" send_message '{"recipient":"10000000002","message":"x"}')
check "level core: a call to send is refused" \
    "$(printf '%s' "$SEND" | field '"error" in d or bool(d["result"].get("isError"))')" True
(cd "$T" && sh ./setup.sh level full > /dev/null 2>&1)
check "level full again, with no restart" "$(has_tool "$(tool_names "$KEY")" send_message)" yes

say "== 7. another address"
# As after a tunnel gave the machine a name: here the same machine by
# its number in place of its name.
OTHER=http://127.0.0.1:$PORT
(cd "$T" && sh ./setup.sh address "$OTHER" > "$T/address.out" 2>&1)
check "setup.sh address" "$?" 0
compose up -d > "$T/up2.log" 2>&1
check "docker compose up -d takes the new address" "$?" 0
i=0
until compose logs gateway 2> /dev/null | grep -q "\"publicOrigin\":\"$OTHER\"" || [ $i -ge 60 ]; do
    i=$((i + 1))
    sleep 1
done
wait_live
STARTED=$(compose logs gateway 2> /dev/null | grep -o '{"event":"gateway_started".*' | tail -1)
check "start line: the new address" "$(printf '%s' "$STARTED" | field 'd["publicOrigin"]')" "$OTHER"
check "the old key opens the page at the new address" "$(curl -sS -m 15 -o "$T/page2.html" -w '%{http_code}' "$OTHER/c/$KEY/setup")" 200
check "the page names the new address" "$(grep -c "$OTHER/c/$KEY/mcp" "$T/page2.html" | some)" yes
check "the page no longer names the old address" "$(grep -c "$ORIGIN/c/" "$T/page2.html")" 0
check "after the change the reader has its place" \
    "$(call "$KEY" whats_new '{"reader":"rehearsal"}' | field 'd["result"]["structuredContent"]["first_look"]')" False
ORIGIN=$OTHER

say "== 8. a new key"
(cd "$T" && sh ./setup.sh new-key > "$T/newkey.out" 2> "$T/newkey.err")
check "setup.sh new-key" "$?" 0
NEW=$(sed -n "s#^ *$ORIGIN/c/\([^/]*\)/mcp\$#\1#p" "$T/newkey.out" | head -1)
check "the old key opens nothing, with no restart" "$(status "/c/$KEY/setup")" 404
check "the new key opens the page, with no restart" "$(status "/c/$NEW/setup")" 200

say "== 9. a link for each assistant"
(cd "$T" && sh ./setup.sh link add reader > "$T/link-add.out" 2> "$T/link-add.err")
check "setup.sh link add" "$?" 0
NAMED=$(sed -n "s#^ *$ORIGIN/c/\([^/]*\)/mcp\$#\1#p" "$T/link-add.out" | head -1)
check "link add printed a key of 43 signs" "${#NAMED}" 43
check "the set-up page of the link, with no restart" "$(status "/c/$NAMED/setup")" 200
curl -sS -m 15 "$ORIGIN/c/$NAMED/setup" > "$T/link-page.html"
check "the page names the link" "$(grep -c 'This link: reader' "$T/link-page.html" | some)" yes
TOOLS=$(tool_names "$NAMED")
check "a core link under a full account: no sending" "$(has_tool "$TOOLS" send_message)" no
check "a core link: reading" "$(has_tool "$TOOLS" list_chats)" yes
SEND=$(call "$NAMED" send_message '{"recipient":"10000000002","message":"x"}')
check "a core link: a call to send is refused" \
    "$(printf '%s' "$SEND" | field '"error" in d or bool(d["result"].get("isError"))')" True
LOOK=$(call "$NAMED" whats_new '{}')
check "whats_new on a link: the reader is the link's name" \
    "$(printf '%s' "$LOOK" | field 'd["result"]["structuredContent"]["reader"]')" reader
(cd "$T" && sh ./setup.sh link list > "$T/link-list.out" 2>&1)
check "setup.sh link list" "$?" 0
check "link list: the link and what it can do" "$(grep -c '^reader  *core  *core ' "$T/link-list.out")" 1
(cd "$T" && sh ./setup.sh link revoke reader > "$T/link-revoke.out" 2>&1)
check "setup.sh link revoke" "$?" 0
check "a revoked link opens nothing, with no restart" "$(status "/c/$NAMED/setup")" 404
check "the first link still works" "$(status "/c/$NEW/setup")" 200

# The reading places: the list beside the running Gateway, then a reset,
# which stops and starts it.
(cd "$T" && sh ./setup.sh readers > "$T/readers.out" 2> "$T/readers.err")
check "setup.sh readers" "$?" 0
check "readers: the revoked link's place is listed" "$(grep -c '^reader  *reader ' "$T/readers.out")" 1
check "readers: no hash" "$(grep -c '[0-9a-f]\{12\}' "$T/readers.out")" 0
(cd "$T" && sh ./setup.sh readers forget reader > "$T/forget.out" 2>&1)
check "setup.sh readers forget" "$?" 0
wait_live
check "the Gateway answers again after the reset" "$(status /livez)" 200
(cd "$T" && sh ./setup.sh readers > "$T/readers2.out" 2>&1)
check "readers: the place of the link is gone" "$(grep -c '^reader  *reader ' "$T/readers2.out")" 0
check "readers: the first link's place stays" "$(grep -c '^default  *rehearsal ' "$T/readers2.out")" 1

say "== 10. restart"
compose restart gateway > /dev/null 2>&1
wait_live
LOOK=$(call "$NEW" whats_new '{"reader":"rehearsal"}')
check "after a restart the reader has its place" "$(printf '%s' "$LOOK" | field 'd["result"]["structuredContent"]["first_look"]')" False
check "a second set-up is refused" "$(cd "$T" && sh ./setup.sh init "$ORIGIN" > /dev/null 2>&1; echo $?)" 1

say "== 11. the log"
compose logs --no-color gateway > "$T/gateway.log" 2>&1
check "the log has the requests by key" "$(grep -c -F '/c/{key}/' "$T/gateway.log" | some)" yes
check "the log asks no helper for codes" "$(grep -c -F 'pairing_requested' "$T/gateway.log")" 0
check "the log has no key: the first" "$(grep -c -F "$KEY" "$T/gateway.log")" 0
check "the log has no key: the second" "$(grep -c -F "$NEW" "$T/gateway.log")" 0
check "the log has no key: the named link's" "$(grep -c -F "$NAMED" "$T/gateway.log")" 0
check "the log names the named link" "$(grep -c -F '"link":"reader"' "$T/gateway.log" | some)" yes

say ""
if [ "$FAILED" -eq 0 ]; then
    say "RESULT: REHEARSAL PASSED"
else
    say "RESULT: $FAILED CHECK(S) FAILED"
    say "--- Gateway log"
    compose logs --tail 20 gateway 2>&1 | cut -c1-300
fi

exit "$FAILED"
