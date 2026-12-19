#!/bin/sh
# Set-up of a single installation: one WhatsApp account, one connector
# key, no OAuth sign-in. See README.md in this directory.
#
#   ./setup.sh init <public-address> [core|extended|full]
#   ./setup.sh new-key
#   ./setup.sh level <core|extended|full>
#   ./setup.sh address <public-address>
#   ./setup.sh pair
#
# It needs only a POSIX shell and the usual tools of macOS and Linux
# (dd, od, base64, grep, tr, cut, sed, date, id, and sha256sum or
# shasum; for "pair" also docker). It writes into this directory only:
# the file .env and the directory data/.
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
    exit 2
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
    cat > "$1.tmp"
    mv "$1.tmp" "$1"
}

# The connector file for a key, into the file named third.
write_connector() { # key subject file
    hash=$(printf '%s' "$1" | sha256_hex)

    [ ${#hash} -eq 64 ] || stop "could not make the SHA-256 of the key"

    {
        printf 'CONNECTOR_KEY_SHA256=%s\n' "$hash"
        printf 'SUBJECT=%s\n' "$2"
        printf 'ISSUED_AT=%s\n' "$(date +%s)"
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

show_links() { # origin key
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
    say "The key is shown only now. If you lose it: ./setup.sh new-key"
}

cmd_init() {
    [ $# -ge 1 ] && [ $# -le 2 ] || usage

    origin=$1
    level=${2:-full}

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

    if [ -e "$ENV_FILE" ] || [ -e "$DATA" ]; then
        need_setup
        stop "this installation is set up already. For a new key: ./setup.sh new-key"
    fi

    key=$(new_key)
    subject=$(new_subject)
    token=$(random_hex 32)

    [ ${#key} -eq 43 ] || stop "could not make a key"
    [ ${#token} -eq 64 ] || stop "could not make a token"
    [ ${#subject} -eq 36 ] || stop "could not make an account name"

    # Everything is made in a directory of its own and moved into place
    # at the end. A set-up that is cut off leaves nothing behind.
    stage=$DIR/.setup.$$

    trap 'rm -rf "$stage"' EXIT
    trap 'exit 130' INT TERM HUP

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
        say "GATEWAY_LISTEN=127.0.0.1:18080"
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
}

cmd_new_key() {
    [ $# -eq 0 ] || usage

    need_setup
    need_tools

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

    printf '%s\n' "$changed" | write_file "$ENV_FILE"

    [ "$(origin_of)" = "$1" ] || stop "the file .env was not changed"

    say "The public address is now $1"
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

[ $# -ge 1 ] || usage

command=$1
shift

case $command in
    init) cmd_init "$@" ;;
    new-key) cmd_new_key "$@" ;;
    level) cmd_level "$@" ;;
    address) cmd_address "$@" ;;
    pair) cmd_pair "$@" ;;
    *) usage ;;
esac
