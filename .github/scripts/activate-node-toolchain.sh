#!/usr/bin/env bash

set -euo pipefail

readonly EXPECTED_NODE_VERSION="v24.14.0"
readonly EXPECTED_NPM_VERSION="11.19.0"

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${GITHUB_ENV:?GITHUB_ENV is required}"
: "${GITHUB_PATH:?GITHUB_PATH is required}"

export COREPACK_HOME="${RUNNER_TEMP}/commons-corepack"
readonly corepack_shim_directory="${RUNNER_TEMP}/commons-corepack-shims"
mkdir -p "$COREPACK_HOME" "$corepack_shim_directory"

corepack enable npm --install-directory "$corepack_shim_directory"
corepack install --global "npm@${EXPECTED_NPM_VERSION}"

export PATH="${corepack_shim_directory}:${PATH}"
hash -r

readonly actual_node_version="$(node --version)"
readonly actual_npm_version="$(npm --version)"
if [[ "$actual_node_version" != "$EXPECTED_NODE_VERSION" ]]; then
  printf 'Expected Node.js %s, received %s\n' "$EXPECTED_NODE_VERSION" "$actual_node_version" >&2
  exit 1
fi
if [[ "$actual_npm_version" != "$EXPECTED_NPM_VERSION" ]]; then
  printf 'Expected npm %s, received %s\n' "$EXPECTED_NPM_VERSION" "$actual_npm_version" >&2
  exit 1
fi

printf '%s\n' "$corepack_shim_directory" >> "$GITHUB_PATH"
printf 'COREPACK_HOME=%s\n' "$COREPACK_HOME" >> "$GITHUB_ENV"
printf 'Node.js %s and npm %s are active through %s\n' \
  "$actual_node_version" "$actual_npm_version" "$(command -v npm)"
