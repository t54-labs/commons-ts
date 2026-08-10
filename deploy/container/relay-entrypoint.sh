#!/bin/sh
set -eu

fail() {
  printf '%s\n' "commons relay container: $1" >&2
  exit 64
}

read_secret() {
  name="$1"
  path="$2"

  [ -n "$path" ] || fail "$name file is required"
  [ -f "$path" ] || fail "$name file is not a regular file"
  [ -r "$path" ] || fail "$name file is not readable"

  size="$(wc -c < "$path" | tr -d '[:space:]')"
  [ "$size" -gt 0 ] 2>/dev/null || fail "$name file is empty"
  [ "$size" -le 4096 ] 2>/dev/null || fail "$name file exceeds 4096 bytes"

  value="$(cat "$path")"
  [ -n "$value" ] || fail "$name is empty"
  case "$value" in
    *"
"*) fail "$name must contain one line" ;;
  esac
  printf '%s' "$value"
}

if [ -n "${COMMONS_RELAY_TOKEN_FILE:-}" ]; then
  [ -z "${COMMONS_RELAY_TOKEN:-}" ] || fail "set COMMONS_RELAY_TOKEN_FILE or COMMONS_RELAY_TOKEN, not both"
  COMMONS_RELAY_TOKEN="$(read_secret "Relay token" "$COMMONS_RELAY_TOKEN_FILE")"
fi

if [ -n "${COMMONS_CONSOLE_TOKEN_FILE:-}" ]; then
  [ -z "${COMMONS_CONSOLE_TOKEN:-}" ] || fail "set COMMONS_CONSOLE_TOKEN_FILE or COMMONS_CONSOLE_TOKEN, not both"
  COMMONS_CONSOLE_TOKEN="$(read_secret "Console token" "$COMMONS_CONSOLE_TOKEN_FILE")"
fi

[ -n "${COMMONS_RELAY_TOKEN:-}" ] || fail "Relay token is required"
[ -n "${COMMONS_CONSOLE_TOKEN:-}" ] || fail "Console token is required"
[ "$COMMONS_RELAY_TOKEN" != "$COMMONS_CONSOLE_TOKEN" ] || fail "Relay and Console tokens must be different"

export COMMONS_RELAY_TOKEN COMMONS_CONSOLE_TOKEN
exec commons "$@"
