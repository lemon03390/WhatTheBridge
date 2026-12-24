#!/bin/sh
# Set-up of a single installation: one WhatsApp account, one connector
# key, no OAuth sign-in. See README.md in this directory.
#
#   ./setup.sh init <public-address> [core|extended|full]
#   ./setup.sh new-key
#   ./setup.sh level <core|extended|full>
#   ./setup.sh address <public-address>
#   ./setup.sh pair
#   ./setup.sh link add <name> [core|extended|full]
#   ./setup.sh link list
#   ./setup.sh link revoke <name>
#   ./setup.sh link new-key <name>
#   ./setup.sh link level <name> <core|extended|full>
#   ./setup.sh readers
#   ./setup.sh readers forget <link> [<reader>]
#
# It needs only a POSIX shell and the usual tools of macOS and Linux
# (dd, od, base64, grep, tr, cut, sed, date, id, and sha256sum or
# shasum; for "pair" and "readers" also docker). It writes into this
# directory only: the file .env and the directory data/. "init" also
# asks Docker, when it is there, whether another directory of this
# machine has containers under the same name.
#
# The key is printed once and not kept: only its SHA-256 is stored.

set -eu
umask 077

DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)

# The account slot of a single installation. The Gateway has a fixed
# table of slots (src/instances.ts); this is its first one that can be
# linked through an assistant or the QR page.
INSTANCE=friend-a

DATA=$DIR/data
ENV_FILE=$DIR/.env
REGISTRY=$DATA/config/accounts.json
TOKEN_FILE=$DATA/secrets/$INSTANCE.env
CONNECTOR_FILE=$DATA/secrets/$INSTANCE.connector
# The named links, one line each (the format and its rules:
# ../src/links.ts).
LINKS_FILE=$DATA/secrets/$INSTANCE.links
# Held by the one command that is writing.
LOCK=$DIR/.setup.lock
LOCK_HELD=0
STAGE=
# 1 from when "readers forget" stops the Gateway until it is started.
GATEWAY_STOPPED=0
# 1 while its command may be writing.
FORGETTING=0

NL='
'

say() { printf '%s\n' "$*"; }

stop() {
    printf 'setup: %s\n' "$*" >&2
    exit 1
}

usage() {
    say "usage: ./setup.sh init <public-address> [core|extended|full]"
    say "       ./setup.sh new-key"
    say "       ./setup.sh level <core|extended|full>"
    say "       ./setup.sh address <public-address>"
    say "       ./setup.sh pair"
    say "       ./setup.sh link add <name> [core|extended|full]"
    say "       ./setup.sh link list"
    say "       ./setup.sh link revoke <name>"
    say "       ./setup.sh link new-key <name>"
    say "       ./setup.sh link level <name> <core|extended|full>"
    say "       ./setup.sh readers"
    say "       ./setup.sh readers forget <link> [<reader>]"
    exit 2
}

# Whether the Gateway that was started answers. One that stops again at
# once does not. A bounded wait: 15 questions, a second apart.
gateway_answers() {
    tries=0

    until docker compose exec -T gateway node -e '
fetch("http://127.0.0.1:18080/livez", { signal: AbortSignal.timeout(2000) })
  .then(answer => process.exit(answer.ok ? 0 : 1))
  .catch(() => process.exit(1))' > /dev/null 2>&1; do
        tries=$((tries + 1))
        [ "$tries" -lt 15 ] || return 1
        sleep 1
    done
}

# Starts the Gateway that this command stopped, and says how it went.
# The mark is cleared only when it has been said: a signal before that
# leaves it, and clean_up starts the Gateway.
start_gateway() {
    [ "$GATEWAY_STOPPED" -eq 1 ] || return 0

    if ! docker compose start gateway; then
        printf 'setup: the Gateway is NOT running: it could not be started again. Start it: docker compose up -d\n' >&2
        GATEWAY_STOPPED=0
        return 1
    fi

    if ! gateway_answers; then
        printf 'setup: the Gateway was started and does not answer: it may be stopping again and again. See why: docker compose logs --tail 50 gateway\n' >&2
        GATEWAY_STOPPED=0
        return 1
    fi

    say "The Gateway is started again. It holds every reading place for 10 minutes after a start: answers say so."
    GATEWAY_STOPPED=0
}

# What is undone or removed when a command ends, however it ends. A
# second Ctrl-C must not cut this off.
clean_up() {
    trap '' INT TERM HUP

    [ "$FORGETTING" -eq 0 ] ||
        printf 'setup: the command was cut off: it is not known whether the place was removed. See: ./setup.sh readers\n' >&2

    # A failure is said by start_gateway; the command ends as it did.
    start_gateway || :
    [ -z "$STAGE" ] || rm -rf "$STAGE"
    [ "$LOCK_HELD" -eq 0 ] || rm -rf "$LOCK"
}

# One writer at a time. A command reads a file, changes it and writes
# it back: two at once would each undo the other, and a revoked key
# would work again. mkdir makes the directory or fails, in one step.
#
# It is removed when the command ends, also after Ctrl-C. A command
# that is killed by force (or a machine that loses power) leaves it.
# It is not taken over by itself: two commands that both found it left
# behind could then both write. The message says how to remove it.
take_lock() {
    if mkdir "$LOCK" 2> /dev/null; then
        LOCK_HELD=1
        trap clean_up EXIT
        trap 'exit 130' INT TERM HUP
        printf '%s\n' "$$" > "$LOCK/pid"
        return 0
    fi

    [ -d "$LOCK" ] || stop "could not make $LOCK"

    owner=$(cat "$LOCK/pid" 2> /dev/null) || owner=

    case $owner in
        '' | *[!0-9]*) holder="it does not say which process made it" ;;
        *)
            if kill -0 "$owner" 2> /dev/null; then
                holder="process $owner is running"
            else
                holder="process $owner, which made it, no longer runs"
            fi
            ;;
    esac

    # A "readers forget" that was killed, or cut off by a restart of the
    # machine, leaves the Gateway as it had it: stopped.
    halted=
    [ ! -e "$LOCK/gateway-stopped" ] ||
        halted=" The command that holds the lock had stopped the Gateway, which may still be stopped: start it with: cd '$DIR' && docker compose up -d"

    stop "another ./setup.sh is at work, or one was cut off ($holder). Nothing was changed. Run the command again when the other has ended. If none is running, remove the lock: rm -r '$LOCK'$halted"
}

# The script must stand beside its Compose file: it writes there what
# that file reads. (Started through a link in another directory, it
# would write beside the link.)
[ -f "$DIR/compose.yaml" ] ||
    stop "compose.yaml is not beside this script: run it in its own directory"

# Every program this needs, asked for before anything is written.
need_tools() {
    for tool in dd od base64 grep tr cut sed date id mv mkdir cat rm; do
        command -v "$tool" > /dev/null 2>&1 ||
            stop "the program '$tool' is needed and was not found"
    done

    command -v sha256sum > /dev/null 2>&1 ||
        command -v shasum > /dev/null 2>&1 ||
        stop "the program 'sha256sum' or 'shasum' is needed and was not found"
}

# n random bytes as lower-case hex.
random_hex() {
    od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'
}

sha256_hex() {
    if command -v sha256sum > /dev/null 2>&1; then
        sha256sum | cut -d' ' -f1
    else
        shasum -a 256 | cut -d' ' -f1
    fi
}

# A connector key: 32 random bytes in the URL-safe alphabet, 43 signs.
new_key() {
    dd if=/dev/urandom bs=32 count=1 2> /dev/null |
        base64 | tr -d '=\n' | tr '+/' '-_'
}

# A random identifier in the form the Gateway asks of an account
# subject (a version 4 UUID).
new_subject() {
    h=$(random_hex 16)
    variant=$(printf '%s' "$h" | cut -c17)

    case $variant in
        [0-3]) variant=8 ;;
        [4-7]) variant=9 ;;
        [89ab]) variant=a ;;
        *) variant=b ;;
    esac

    printf '%s-%s-4%s-%s%s-%s\n' \
        "$(printf '%s' "$h" | cut -c1-8)" \
        "$(printf '%s' "$h" | cut -c9-12)" \
        "$(printf '%s' "$h" | cut -c14-16)" \
        "$variant" \
        "$(printf '%s' "$h" | cut -c18-20)" \
        "$(printf '%s' "$h" | cut -c21-32)"
}

# Stops unless the value is an address the Gateway takes. Its rule for
# WHATTHEBRIDGE_PUBLIC_ORIGIN (src/settings.ts) is: the address is exactly
# what a browser sends as an origin. This rule is narrower and inside
# it: http or https, a host in lower case, an optional port that is
# not the usual one, and nothing after it.
check_origin() {
    # One line only: the checks below look at each line by itself.
    case $1 in
        *'
'*) stop "the public address must be one line" ;;
    esac

    case $1 in
        http://?* | https://?*) ;;
        *) stop "the public address must start with http:// or https://" ;;
    esac

    if ! printf '%s\n' "$1" |
        grep -Eq '^https?://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[1-9][0-9]{0,4})?$'; then
        stop "the public address must be http:// or https://, a host name in lower case, and at most a port: no slash at the end, no path, no spaces (for example https://wa.example.org)"
    fi

    case $1 in
        https://*:443 | http://*:80)
            stop "leave the port out of the public address when it is the usual one (443 for https, 80 for http)"
            ;;
    esac

    host=${1#*://}

    case $host in
        *:*)
            [ "${host##*:}" -le 65535 ] ||
                stop "the port of the public address must be from 1 to 65535"
            host=${host%%:*}
            ;;
    esac

    # A host that ends in a number is read as an IP address, and is
    # then rewritten unless it is in the usual form of four numbers.
    last=${host##*.}

    case $last in
        0x*)
            if printf '%s\n' "$last" | grep -Eq '^0x[0-9a-f]*$'; then
                stop "the host of the public address must not end in a number, unless it is an IP address like 192.168.1.10"
            fi
            ;;
        *[!0-9]*) ;;
        *)
            byte='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'

            printf '%s\n' "$host" | grep -Eq "^($byte\\.){3}$byte\$" ||
                stop "the host of the public address must not end in a number, unless it is an IP address like 192.168.1.10"
            ;;
    esac
}

check_level() {
    case $1 in
        core | extended | full) ;;
        *) stop "the level must be core, extended or full" ;;
    esac
}

# Writes standard input to a file that is complete or not there: a
# temporary file beside it, moved into place.
write_file() {
    if ! { cat > "$1.tmp" && mv "$1.tmp" "$1"; }; then
        rm -f "$1.tmp"
        stop "could not write $1"
    fi
}

# The SHA-256 of a key, or a stop.
hash_of() { # key
    hash=$(printf '%s' "$1" | sha256_hex)

    [ ${#hash} -eq 64 ] || stop "could not make the SHA-256 of the key"

    printf '%s\n' "$hash"
}

# The time in seconds, or a stop.
now_seconds() {
    seconds=$(date +%s) || stop "could not read the time"

    case $seconds in
        '' | *[!0-9]*) stop "could not read the time" ;;
    esac

    printf '%s\n' "$seconds"
}

# The connector file for a key, into the file named third. A fourth
# word is written as a comment.
write_connector() { # key subject file [note]
    key_hash=$(hash_of "$1")
    issued=$(now_seconds)

    {
        printf 'CONNECTOR_KEY_SHA256=%s\n' "$key_hash"
        printf 'SUBJECT=%s\n' "$2"
        printf 'ISSUED_AT=%s\n' "$issued"
        [ $# -lt 4 ] || printf '# %s\n' "$4"
    } | write_file "$3"
}

write_registry() { # subject level file
    printf '[{"subject":"%s","instance":"%s","enabled":true,"permissionLevel":"%s"}]\n' \
        "$1" "$INSTANCE" "$2" | write_file "$3"
}

# Stops unless this installation is set up, whole.
need_setup() {
    if [ ! -e "$ENV_FILE" ] && [ ! -e "$DATA" ]; then
        stop "not set up yet: ./setup.sh init <public-address>"
    fi

    if [ ! -f "$ENV_FILE" ] || [ ! -f "$CONNECTOR_FILE" ] ||
        [ ! -f "$REGISTRY" ] || [ ! -f "$TOKEN_FILE" ]; then
        stop "this installation is not whole: a set-up was cut off, or a file was removed. To start again: stop the containers (docker compose down), delete the directory data/ and the file .env, and run ./setup.sh init. That also removes the WhatsApp link: you link again with ./setup.sh pair"
    fi
}

# The public address in .env, checked: the file can be changed by hand.
origin_of() {
    origin=$(sed -n 's/^GATEWAY_PUBLIC_ORIGIN=//p' "$ENV_FILE")

    [ -n "$origin" ] || stop "the file .env has no GATEWAY_PUBLIC_ORIGIN"

    check_origin "$origin"
    printf '%s\n' "$origin"
}

subject_of() {
    subject=$(sed -n 's/^SUBJECT=//p' "$CONNECTOR_FILE")

    [ -n "$subject" ] || stop "the connector file has no subject"

    printf '%s\n' "$subject"
}

show_links() { # origin key [command that makes a new one]
    say ""
    say "Your connector link. It is your key: whoever has it has your"
    say "WhatsApp. Paste it only into an assistant you use."
    say ""
    say "    $1/c/$2/mcp"
    say ""
    say "The page with the steps for Claude, ChatGPT and Muse:"
    say ""
    say "    $1/c/$2/setup"
    say ""
    say "The key is shown only now. If you lose it: ${3:-./setup.sh new-key}"
}

# The port of an address that is this machine itself, with a port:
# there the Gateway must listen on that port, or the link is dead.
# Nothing for every other address.
local_port() { # origin
    case $1 in
        http://localhost:* | http://127.0.0.1:*) say "${1##*:}" ;;
    esac
}

# The name Compose gives the project: from the environment or .env,
# else from compose.yaml.
project_name() {
    name=${COMPOSE_PROJECT_NAME:-}

    if [ -z "$name" ] && [ -f "$ENV_FILE" ]; then
        name=$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "$ENV_FILE")
    fi

    [ -n "$name" ] ||
        name=$(sed -n 's/^name: *//p' "$DIR/compose.yaml")

    say "$name"
}

# Two directories with one project name share one set of containers:
# "docker compose up" in the second makes the containers of the first
# anew over its own data/, and the link of the first stops working.
refuse_other_installation() {
    project=$(project_name)

    [ -n "$project" ] ||
        stop "could not read the name of the project from compose.yaml"

    places=$(docker ps -a --filter "label=com.docker.compose.project=$project" \
        --format '{{.Label "com.docker.compose.project.working_dir"}}') ||
        stop "could not ask Docker which containers there are. Is it running? Nothing was changed"

    here=$(CDPATH='' cd -- "$DIR" && pwd -P)

    while IFS= read -r place; do
        [ -n "$place" ] || continue
        # A directory that is gone cannot be this one.
        there=$(CDPATH='' cd -- "$place" 2> /dev/null && pwd -P) || there=$place

        [ "$there" = "$here" ] ||
            stop "Docker has containers of the project '$project' that were made from another directory: $place
Going on here would replace them with containers that use the data/ of this directory, and the link of that installation would stop working. Nothing was changed.
To update that installation, go to its directory: git pull, then docker compose up -d --build.
To use this directory in its place, first stop that one: docker compose down, in its directory (if the directory is gone: docker compose -p '$project' down). Its data/ stays."
    done << EOF
$places
EOF
}

# Why Docker cannot be used now, or nothing.
docker_trouble() {
    if ! command -v docker > /dev/null 2>&1; then
        say "the program 'docker' was not found"
    elif ! docker compose version > /dev/null 2>&1; then
        say "Docker Compose v2 is not there (\"docker compose version\" fails)"
    elif ! docker info > /dev/null 2>&1; then
        say "Docker does not answer (\"docker info\" fails): is it running, and may your user use it?"
    fi
}

cmd_init() {
    if [ $# -lt 1 ] || [ $# -gt 2 ]; then usage; fi

    origin=$1
    # Reading only, unless the person asks for more.
    level=${2:-core}

    check_origin "$origin"
    check_level "$level"
    need_tools

    uid=$(id -u)
    gid=$(id -g)

    case $uid:$gid in
        *[!0-9:]* | : | *: | :*) stop "could not read your user and group number" ;;
    esac

    # The containers run as the user who sets this up. As root they
    # would run as root, and the files would be root's.
    [ "$uid" -ne 0 ] ||
        stop "do not run this as root or with sudo: run it as yourself"

    take_lock

    if [ -e "$ENV_FILE" ] || [ -e "$DATA" ]; then
        need_setup
        stop "this installation is set up already. For a new key: ./setup.sh new-key"
    fi

    # Without a working Docker the files are written all the same, and
    # the end says what is missing.
    trouble=$(docker_trouble)
    [ -n "$trouble" ] || refuse_other_installation

    port=$(local_port "$origin")

    key=$(new_key)
    subject=$(new_subject)
    token=$(random_hex 32)

    [ ${#key} -eq 43 ] || stop "could not make a key"
    [ ${#token} -eq 64 ] || stop "could not make a token"
    [ ${#subject} -eq 36 ] || stop "could not make an account name"

    # Everything is made in a directory of its own and moved into place
    # at the end. A set-up that is cut off leaves nothing behind.
    stage=$DIR/.setup.$$
    STAGE=$stage

    mkdir "$stage"
    mkdir -p "$stage/data/config" "$stage/data/secrets" \
        "$stage/data/state" "$stage/data/bridge"

    write_registry "$subject" "$level" "$stage/data/config/accounts.json"

    printf 'WHATSAPP_MCP_TOKEN=%s\n' "$token" |
        write_file "$stage/data/secrets/$INSTANCE.env"

    write_connector "$key" "$subject" \
        "$stage/data/secrets/$INSTANCE.connector"

    {
        say "# Written by ./setup.sh init. Read by Docker Compose."
        say "#"
        say "# The address the assistants reach this Gateway at. After a"
        say "# change: docker compose up -d"
        say "GATEWAY_PUBLIC_ORIGIN=$origin"
        say "#"
        say "# Where the Gateway listens on this machine. For other"
        say "# machines of your network: 0.0.0.0:18080 (read the README"
        say "# first: that is plain http)."
        say "GATEWAY_LISTEN=127.0.0.1:${port:-18080}"
        say "#"
        say "# The containers run as you, so that they can read and"
        say "# write the files in data/."
        say "GATEWAY_UID=$uid"
        say "GATEWAY_GID=$gid"
    } | write_file "$stage/env"

    mv "$stage/data" "$DATA"
    mv "$stage/env" "$ENV_FILE"

    say "Set up in $DIR"
    say "Next: docker compose up -d --build   (in this directory)"
    say "Then: ./setup.sh pair                (to link WhatsApp)"
    show_links "$origin" "$key"
    say ""

    case $level in
        core) say "The level core: read only, nothing is sent or changed." ;;
        extended) say "The level extended: read only, nothing is sent or changed; with media, contacts and groups." ;;
        full) say "The level full: the assistant can also send, edit and delete as you." ;;
    esac

    say "To change it at any time:"
    say "    ./setup.sh level core       read only: nothing is sent or changed"
    say "    ./setup.sh level extended   read only, with media, contacts and groups"
    say "    ./setup.sh level full       also send, edit and delete"
    say "A link of its own for each assistant: ./setup.sh link add <name>"

    [ -z "$trouble" ] || {
        printf '\nsetup: warning: %s\n' "$trouble" >&2
        printf 'setup: warning: the files are written and the link above is yours. Mend Docker before the next step.\n' >&2
    }
}

cmd_new_key() {
    [ $# -eq 0 ] || usage

    need_setup
    need_tools
    take_lock

    # Everything that can fail is read before the old key is replaced.
    origin=$(origin_of)
    subject=$(subject_of)
    key=$(new_key)

    [ ${#key} -eq 43 ] || stop "could not make a key"

    write_connector "$key" "$subject" "$CONNECTOR_FILE"

    say "The old key no longer works. The Gateway reads the new one at"
    say "the next request; no restart is needed. Put the new link into"
    say "every assistant that had the old one."
    show_links "$origin" "$key"
}

cmd_level() {
    [ $# -eq 1 ] || usage

    check_level "$1"
    need_setup
    need_tools
    take_lock

    subject=$(subject_of)

    write_registry "$subject" "$1" "$REGISTRY"

    say "The level is now $1. It takes effect at the next request; no"
    say "restart is needed."
}

# A new public address, for example when a tunnel gives the machine a
# name. The key stays: only the first part of the link changes.
cmd_address() {
    [ $# -eq 1 ] || usage

    check_origin "$1"
    need_setup
    need_tools

    # The line must be there once: the file can be changed by hand.
    lines=$(grep -c '^GATEWAY_PUBLIC_ORIGIN=' "$ENV_FILE" || true)

    [ "$lines" -eq 1 ] ||
        stop "the file .env must have the line GATEWAY_PUBLIC_ORIGIN= once"

    # Read whole before the file is replaced: a failed read must not
    # leave an empty file.
    changed=$(sed "s#^GATEWAY_PUBLIC_ORIGIN=.*#GATEWAY_PUBLIC_ORIGIN=$1#" "$ENV_FILE") ||
        stop "could not read the file .env"

    case $changed in
        *"GATEWAY_PUBLIC_ORIGIN=$1"*) ;;
        *) stop "could not change the file .env" ;;
    esac

    # A local address with a port: the Gateway must listen there. Only
    # the usual line is moved; one that was opened by hand is left.
    port=$(local_port "$1")
    listening=

    if [ -n "$port" ]; then
        if printf '%s\n' "$changed" |
            grep -q '^GATEWAY_LISTEN=127\.0\.0\.1:[0-9]*$'; then
            changed=$(printf '%s\n' "$changed" |
                sed "s#^GATEWAY_LISTEN=127\.0\.0\.1:[0-9]*\$#GATEWAY_LISTEN=127.0.0.1:$port#") ||
                stop "could not change the file .env"
            listening="The Gateway now listens on 127.0.0.1:$port"
        else
            listening="GATEWAY_LISTEN in .env was not changed: the Gateway must listen on port $port for this address"
        fi
    fi

    printf '%s\n' "$changed" | write_file "$ENV_FILE"

    [ "$(origin_of)" = "$1" ] || stop "the file .env was not changed"

    say "The public address is now $1"
    [ -z "$listening" ] || say "$listening"
    say "Start the Gateway with it, or start it anew: docker compose up -d"
    say ""
    say "Your key stays the same. Your connector link is the old one"
    say "with the new address in front:"
    say ""
    say "    $1/c/<your key>/mcp"
    say ""
    say "If you did not keep the key: ./setup.sh new-key"
}

# The bridge offers a QR code for a few minutes after it starts, and
# prints it. So: start it anew and show what it prints.
cmd_pair() {
    [ $# -eq 0 ] || usage

    need_setup

    command -v docker > /dev/null 2>&1 ||
        stop "the program 'docker' is needed and was not found"

    cd "$DIR"

    docker compose version > /dev/null 2>&1 ||
        stop "Docker Compose v2 is needed: \"docker compose version\" fails"

    refuse_other_installation

    running=$(gateway_in running) ||
        stop "could not ask Docker whether the Gateway runs"
    [ -n "$running" ] ||
        stop "the Gateway is not running. Start it first: docker compose up -d --build (if it stops again: docker compose logs --tail 50 gateway)"

    # The Gateway knows whether the bridge is linked.
    if docker compose exec -T gateway node -e '
fetch("http://127.0.0.1:18080/healthz")
  .then(answer => answer.json())
  .then(health => process.exit(health.usableInstances.length > 0 ? 0 : 1))
  .catch(() => process.exit(1))' > /dev/null 2>&1; then
        say "WhatsApp is linked already. There is nothing to do."
        say "(To link another phone, first remove this device on the"
        say "old one: WhatsApp > Settings > Linked devices.)"
        exit 0
    fi

    say "Starting the bridge anew for a QR code …"
    docker compose up -d --force-recreate bridge
    say ""
    say "On the phone, in WhatsApp: Settings > Linked devices >"
    say "Link a device. Scan the code below. Stop this view with"
    say "Ctrl-C; the bridge goes on running. No code after a minute?"
    say "Run this again."
    say ""
    exec docker compose logs --follow bridge
}

# ---------------------------------------------------- a link per assistant

check_name() { # name
    case $1 in
        '' | -* | *[!abcdefghijklmnopqrstuvwxyz0123456789-]*)
            stop "the name of a link is 1 to 24 lower case letters, digits or hyphens, and does not start with a hyphen"
            ;;
    esac

    [ ${#1} -le 24 ] ||
        stop "the name of a link is 1 to 24 lower case letters, digits or hyphens, and does not start with a hyphen"

    reserved "$1" &&
        stop "the name '$1' is reserved: take another one"

    return 0
}

reserved() { # name
    case $1 in
        default | core | extended | full | all) return 0 ;;
    esac

    return 1
}

# What a link of this level does, in words.
level_words() {
    case $1 in
        core) say "read only, nothing is sent or changed" ;;
        extended) say "read only, nothing is sent or changed; with media, contacts and groups" ;;
        full) say "the assistant can also send, edit and delete as you" ;;
    esac
}

lower_of() { # level level
    case "$1 $2" in
        *core*) say core ;;
        *extended*) say extended ;;
        *) say full ;;
    esac
}

# The level of the account: the ceiling of every link.
account_level() {
    registry=$(cat "$REGISTRY") ||
        stop "could not read data/config/accounts.json"

    found=$(printf '%s\n' "$registry" |
        sed -n 's/.*"permissionLevel"[[:space:]]*:[[:space:]]*"\([a-z]*\)".*/\1/p') ||
        stop "could not read the level of the account"

    case $found in
        core | extended | full) say "$found" ;;
        '')
            # None given: the Gateway reads that as full.
            case $registry in
                *permissionLevel*) stop "could not read the level of the account in data/config/accounts.json" ;;
                *) say full ;;
            esac
            ;;
        *) stop "could not read the level of the account in data/config/accounts.json" ;;
    esac
}

# The account of the installation, in the form a links line takes.
link_subject() {
    value=$(subject_of)

    case $value in
        *"$NL"*) stop "the connector file has no usable subject" ;;
    esac

    printf '%s\n' "$value" |
        grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' ||
        stop "the connector file has no usable subject"

    printf '%s\n' "$value"
}

bad_links() { # reason
    stop "the file data/secrets/$INSTANCE.links is not one the Gateway accepts ($1). Until it is mended, no named link works; the first link does. Mend the file, or delete it to remove all named links"
}

# Reads the links file and checks it by the rules of the Gateway's
# parser (../src/links.ts). Sets LINKS (its lines, without the last line
# end), HAS_LINKS (1: the file holds something), NAMES (" a b ") and
# COUNT. The messages never show a line: it holds a hash.
read_links() {
    LINKS=
    HAS_LINKS=0
    NAMES=' '
    COUNT=0

    [ -e "$LINKS_FILE" ] || return 0
    [ -f "$LINKS_FILE" ] || bad_links "it is not a file"

    # A NUL byte first: the shell drops NUL bytes when it reads a file,
    # and would then take a file that the Gateway refuses, show links
    # that are closed, and open them again with the next write.
    bytes=$(od -An -v -tx1 "$LINKS_FILE") ||
        stop "could not read the file data/secrets/$INSTANCE.links"

    case $bytes in
        *' 00'*)
            stop "the file data/secrets/$INSTANCE.links is not one the Gateway accepts: it has a NUL byte, so it is damaged. Until it is repaired no named link works; the first link does. Delete the file, which ends every named link (rm '$LINKS_FILE'), then make them again: ./setup.sh link add <name>"
            ;;
    esac

    # The "x" keeps the line ends at the end of the file.
    LINKS=$(cat "$LINKS_FILE" && printf x) ||
        stop "could not read the file data/secrets/$INSTANCE.links"
    LINKS=${LINKS%x}

    [ -n "$LINKS" ] || return 0
    HAS_LINKS=1

    [ ${#LINKS} -le 8192 ] || bad_links "it is larger than 8 KiB"

    cr=$(printf '\r')

    # A last line with no line end keeps its carriage return for the
    # Gateway, which then refuses it unless it is blank or a comment.
    case $LINKS in
        *"$cr")
            case ${LINKS##*"$NL"} in
                '#'*) ;;
                *[![:space:]]*) bad_links "its last line does not end" ;;
            esac
            ;;
    esac

    LINKS=${LINKS%"$NL"}
    hashes=' '
    number=0

    while IFS= read -r line; do
        number=$((number + 1))
        entry=${line%"$cr"}

        case $entry in
            '#'*) continue ;;
            *[![:space:]]*) ;;
            *) continue ;;
        esac

        printf '%s\n' "$entry" |
            grep -Eq '^[a-z0-9][a-z0-9-]{0,23} (core|extended|full) [a-f0-9]{64} [0-9]{1,15} [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' ||
            bad_links "line $number is not: name level hash time account"

        # Checked above: five words with nothing a shell reads.
        # shellcheck disable=SC2086
        set -- $entry

        reserved "$1" && bad_links "line $number has a reserved name"

        case $NAMES in
            *" $1 "*) bad_links "line $number has a name a second time" ;;
        esac

        case $hashes in
            *" $3 "*) bad_links "line $number has a key a second time" ;;
        esac

        NAMES="$NAMES$1 "
        hashes="$hashes$3 "
        COUNT=$((COUNT + 1))

        [ "$COUNT" -le 8 ] || bad_links "it has more than 8 links"
    done << EOF
$LINKS
EOF
}

# Sets FOUND_LEVEL, FOUND_KEY_HASH, FOUND_ISSUED and FOUND_SUBJECT
# from the line of a link, or stops. After read_links.
find_link() { # name
    case $NAMES in
        *" $1 "*) ;;
        *) stop "there is no link '$1'. See: ./setup.sh link list" ;;
    esac

    wanted=$1

    while IFS= read -r line; do
        case $line in
            "$wanted "*)
                # shellcheck disable=SC2086
                set -- ${line%"$(printf '\r')"}
                FOUND_LEVEL=$2
                FOUND_KEY_HASH=$3
                FOUND_ISSUED=$4
                FOUND_SUBJECT=$5
                ;;
        esac
    done << EOF
$LINKS
EOF
}

# Writes the links file with the line of a link replaced, or left out
# when the replacement is empty. Every other line is written as it was.
rewrite_link() { # name replacement
    written=

    while IFS= read -r line; do
        case $line in
            "$1 "*)
                [ -n "$2" ] || continue
                line=$2
                ;;
        esac

        written=$written$line$NL
    done << EOF
$LINKS
EOF

    # The Gateway refuses a larger file, and with it every named link.
    [ ${#written} -le 8192 ] ||
        stop "the file data/secrets/$INSTANCE.links would be larger than 8 KiB: take comments out of it. Nothing was changed"

    printf '%s' "$written" | write_file "$LINKS_FILE"
}

# Says so when the account allows less than the link.
show_ceiling() { # account link
    if [ "$(lower_of "$1" "$2")" != "$2" ]; then
        say "The account's level is $1, which is lower: this link can do no"
        say "more than $1 until ./setup.sh level raises it."
    fi
}

cmd_link_add() {
    if [ $# -lt 1 ] || [ $# -gt 2 ]; then usage; fi

    name=$1
    # Reading only, unless the person asks for more.
    level=${2:-core}

    check_name "$name"
    check_level "$level"
    need_setup
    need_tools
    take_lock

    # Everything that can fail is read before the file is replaced.
    origin=$(origin_of)
    subject=$(link_subject)
    account=$(account_level)
    read_links

    case $NAMES in
        *" $name "*) stop "there is a link '$name' already. For a new key: ./setup.sh link new-key $name" ;;
    esac

    [ "$COUNT" -lt 8 ] ||
        stop "there are 8 links already, which is the most. Remove one first: ./setup.sh link revoke <name>"

    key=$(new_key)

    [ ${#key} -eq 43 ] || stop "could not make a key"

    key_hash=$(hash_of "$key")
    issued=$(now_seconds)
    content="$name $level $key_hash $issued $subject$NL"

    if [ "$HAS_LINKS" -eq 1 ]; then
        content=$LINKS$NL$content
    fi

    [ ${#content} -le 8192 ] ||
        stop "the file data/secrets/$INSTANCE.links would be larger than 8 KiB: take comments out of it"

    printf '%s' "$content" | write_file "$LINKS_FILE"

    say "The link '$name' is made. Level $level: $(level_words "$level")."
    show_ceiling "$account" "$level"
    say "It is for one assistant: it has a place of its own in whats_new."
    say "A name that was used before (by a link, or as a reader of the"
    say "first link) goes on from where that name stopped. To start fresh,"
    say "delete the old places first: ./setup.sh readers lists them, and"
    say "./setup.sh readers forget <link> [<reader>] deletes."
    say "The Gateway reads it at the next request; no restart is needed."
    show_links "$origin" "$key" "./setup.sh link new-key $name"
}

# The day of a time in seconds. GNU date takes -d @n, BSD date -r n.
day_of() {
    case $1 in
        '' | *[!0-9]*) say unknown ;;
        *)
            date -u -d "@$1" +%Y-%m-%d 2> /dev/null ||
                date -u -r "$1" +%Y-%m-%d ||
                say unknown
            ;;
    esac
}

link_row() { # name level can-do made
    printf '%-24s  %-8s  %-18s  %s\n' "$1" "$2" "$3" "$4"
}

cmd_link_list() {
    [ $# -eq 0 ] || usage

    need_setup
    need_tools

    account=$(account_level)
    read_links

    issued=$(sed -n 's/^ISSUED_AT=//p' "$CONNECTOR_FILE") ||
        stop "could not read the connector file"

    link_row name level "can do now" "key made"

    if grep -q '^# revoked' "$CONNECTOR_FILE"; then
        link_row default account "nothing (revoked)" "$(day_of "$issued")"
    else
        link_row default account "$account" "$(day_of "$issued")"
    fi

    if [ "$HAS_LINKS" -eq 1 ]; then
        while IFS= read -r line; do
            entry=${line%"$(printf '\r')"}

            case $entry in
                '#'*) continue ;;
                *[![:space:]]*) ;;
                *) continue ;;
            esac

            # Checked by read_links.
            # shellcheck disable=SC2086
            set -- $entry

            link_row "$1" "$2" "$(lower_of "$account" "$2")" "$(day_of "$4")"
        done << EOF
$LINKS
EOF
    fi

    say ""
    say "default is the first link, of ./setup.sh init. The level of the"
    say "account (./setup.sh level) is the most any link can do."
}

cmd_link_revoke() {
    [ $# -eq 1 ] || usage

    name=$1

    if [ "$name" = default ]; then
        need_setup
        need_tools
        take_lock

        # The file stays: the installation needs it, and the account's
        # name is in it. It gets the hash of a key that nobody is told.
        subject=$(link_subject)
        key=$(new_key)

        [ ${#key} -eq 43 ] || stop "could not make a key"

        write_connector "$key" "$subject" "$CONNECTOR_FILE" \
            "revoked: ./setup.sh new-key makes a new first link"

        say "The first link is closed: its key no longer works, at the next"
        say "request. For a new first link: ./setup.sh new-key"
        return
    fi

    check_name "$name"
    need_setup
    need_tools
    take_lock
    read_links
    find_link "$name"
    rewrite_link "$name" ""

    say "The link '$name' is removed: its key no longer works, at the next"
    say "request. Its place in whats_new stays: a link added later under"
    say "the same name goes on from it. To delete the place:"
    say "./setup.sh readers forget $name"
}

cmd_link_new_key() {
    [ $# -eq 1 ] || usage

    name=$1

    [ "$name" != default ] ||
        stop "for a new key of the first link: ./setup.sh new-key"

    check_name "$name"
    need_setup
    need_tools
    take_lock

    origin=$(origin_of)
    read_links
    find_link "$name"

    key=$(new_key)

    [ ${#key} -eq 43 ] || stop "could not make a key"

    key_hash=$(hash_of "$key")
    issued=$(now_seconds)

    rewrite_link "$name" \
        "$name $FOUND_LEVEL $key_hash $issued $FOUND_SUBJECT"

    say "The old key of the link '$name' no longer works. The Gateway reads"
    say "the new one at the next request; no restart is needed. Put the new"
    say "link into the assistant that had the old one."
    show_links "$origin" "$key" "./setup.sh link new-key $name"
}

cmd_link_level() {
    [ $# -eq 2 ] || usage

    name=$1
    level=$2

    [ "$name" != default ] ||
        stop "the first link has the level of the account: ./setup.sh level <core|extended|full>"

    check_name "$name"
    check_level "$level"
    need_setup
    need_tools
    take_lock

    account=$(account_level)
    read_links
    find_link "$name"

    rewrite_link "$name" \
        "$name $level $FOUND_KEY_HASH $FOUND_ISSUED $FOUND_SUBJECT"

    say "The link '$name' now has the level $level. It takes effect at the"
    say "next request; no restart is needed."
    show_ceiling "$account" "$level"
}

cmd_link() {
    [ $# -ge 1 ] || usage

    # Letter ranges and lengths mean bytes of ASCII, whatever the
    # settings of the terminal are.
    LC_ALL=C
    export LC_ALL

    action=$1
    shift

    case $action in
        add) cmd_link_add "$@" ;;
        list) cmd_link_list "$@" ;;
        revoke) cmd_link_revoke "$@" ;;
        new-key) cmd_link_new_key "$@" ;;
        level) cmd_link_level "$@" ;;
        *) usage ;;
    esac
}

# ---------------------------------------------------- the reading places

# The places of whats_new are written by the Gateway. The command of its
# image (../src/readers.ts) reads and changes them, in a container of
# its own.
need_docker() {
    command -v docker > /dev/null 2>&1 ||
        stop "the program 'docker' is needed and was not found"
}

readers_command() {
    docker compose run --rm --no-deps -T gateway dist/readers-cli.js "$@"
}

cmd_readers_list() {
    need_setup
    need_docker

    cd "$DIR"

    readers_command list ||
        stop "the list of reading places is not complete (see above). If the command was not found, the image is older than the code: docker compose up -d --build"
}

# The ids of the Gateway's container when it is in this state.
gateway_in() {
    docker compose ps -q --status "$1" gateway
}

# The words "forget" takes: the command of the image takes the same
# (../tests/support/reader-words.ts). Checked before the Gateway is
# stopped.
check_reader_words() { # link [reader]
    wrong="the names are those that ./setup.sh readers prints"

    case $1 in
        '' | [!abcdefghijklmnopqrstuvwxyz0123456789]* | *[!abcdefghijklmnopqrstuvwxyz0123456789.:-]*)
            stop "$wrong"
            ;;
    esac

    [ $# -eq 2 ] || return 0

    case $2 in
        '' | [!A-Za-z0-9]* | *[!A-Za-z0-9_-]*) stop "$wrong" ;;
    esac

    [ ${#2} -le 32 ] || stop "$wrong"
}

# A running Gateway holds the places in memory and would write them back:
# it is stopped for the change.
cmd_readers_forget() {
    if [ $# -lt 1 ] || [ $# -gt 2 ]; then usage; fi

    check_reader_words "$@"
    need_setup
    need_tools
    need_docker
    command -v sleep > /dev/null 2>&1 ||
        stop "the program 'sleep' is needed and was not found"
    take_lock

    cd "$DIR"

    refuse_other_installation

    unsure="could not ask Docker whether the Gateway runs. No reading place was removed"

    # A paused Gateway keeps the places in memory, and writes them back
    # when it goes on.
    paused=$(gateway_in paused) || stop "$unsure"
    [ -z "$paused" ] ||
        stop "the Gateway is paused: it holds the reading places and would write them back. Run: docker compose unpause gateway, then run this again. No reading place was removed"

    restarting=$(gateway_in restarting) || stop "$unsure"
    [ -z "$restarting" ] ||
        stop "the Gateway is restarting again and again. See why: docker compose logs --tail 50 gateway. To delete the place first: docker compose stop gateway, run this again, then docker compose up -d. No reading place was removed"

    # None of the three: the container is exited, created or dead, or
    # there is none. No process holds the places.
    running=$(gateway_in running) || stop "$unsure"

    if [ -n "$running" ]; then
        say "Stopping the Gateway …"
        # For the message of take_lock, should this be killed.
        : > "$LOCK/gateway-stopped"
        GATEWAY_STOPPED=1
        docker compose stop gateway ||
            stop "the Gateway could not be stopped. No reading place was removed"
    else
        say "The Gateway was not running; it is not started."
    fi

    status=0
    FORGETTING=1
    readers_command forget "$@" || status=$?
    FORGETTING=0

    started=0
    start_gateway || started=1

    # 1 and 2: the command wrote nothing. The file is replaced in one
    # step, so after any other end it is the old one or the new one.
    case $status in
        0)
            [ "$started" -eq 0 ] ||
                stop "The place was removed, but see above: the Gateway is not running"
            ;;
        1 | 2)
            stop "No reading place was removed (see above). After an update, build the image anew: docker compose up -d --build"
            ;;
        *)
            stop "the command ended with status $status: it is not known whether the place was removed. See: ./setup.sh readers"
            ;;
    esac
}

cmd_readers() {
    # Letter ranges mean ASCII, whatever the terminal is set to.
    LC_ALL=C
    export LC_ALL

    case ${1-} in
        '')
            [ $# -eq 0 ] || usage
            cmd_readers_list
            ;;
        forget)
            shift
            cmd_readers_forget "$@"
            ;;
        *) usage ;;
    esac
}

[ $# -ge 1 ] || usage

command=$1
shift

case $command in
    init) cmd_init "$@" ;;
    new-key) cmd_new_key "$@" ;;
    level) cmd_level "$@" ;;
    address) cmd_address "$@" ;;
    pair) cmd_pair "$@" ;;
    link) cmd_link "$@" ;;
    readers) cmd_readers "$@" ;;
    *) usage ;;
esac
