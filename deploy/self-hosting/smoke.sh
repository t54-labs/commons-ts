#!/usr/bin/env bash
set -euo pipefail
SMOKE_STARTED_AT="$(date +%s)"

SELF_HOSTING_DIRECTORY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SELF_HOSTING_DIRECTORY/compose.yaml"

if [[ $# -gt 1 ]]; then
  printf '%s\n' "usage: smoke.sh [PREPARED_BUILD_CONTEXT]" >&2
  exit 64
fi

CONTEXT_ARGUMENT="${1:-$SELF_HOSTING_DIRECTORY}"
if [[ ! -d "$CONTEXT_ARGUMENT" ]]; then
  printf '%s\n' "prepared build context does not exist: $CONTEXT_ARGUMENT" >&2
  exit 64
fi

export COMMONS_BUILD_CONTEXT="$(cd "$CONTEXT_ARGUMENT" && pwd)"
export COMMONS_RELAY_IMAGE="${COMMONS_RELAY_IMAGE:-agent-commons-relay:m114-smoke}"
export COMMONS_CONSOLE_IMAGE="${COMMONS_CONSOLE_IMAGE:-agent-commons-console:m114-smoke}"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-commons-m114-smoke-$$}"
export COMMONS_WORKSPACE_ID="m114-smoke"
export COMMONS_WORKSPACE_NAME="M11.4 Smoke"
export COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS="86400"

TEMPORARY="$(mktemp -d "${TMPDIR:-/tmp}/commons-m114-smoke.XXXXXX")"
cleanup() {
  if [[ -n "${TLS_PROXY_PID:-}" ]]; then
    kill "$TLS_PROXY_PID" >/dev/null 2>&1 || true
    wait "$TLS_PROXY_PID" >/dev/null 2>&1 || true
  fi
  docker compose -f "$COMPOSE_FILE" --profile tools down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$TEMPORARY"
}
trap cleanup EXIT INT TERM

node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex")+"\n")' > "$TEMPORARY/relay-token"
node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex")+"\n")' > "$TEMPORARY/console-token"
chmod 0600 "$TEMPORARY/relay-token" "$TEMPORARY/console-token"
export COMMONS_RELAY_TOKEN_FILE="$TEMPORARY/relay-token"
export COMMONS_CONSOLE_TOKEN_FILE="$TEMPORARY/console-token"
export COMMONS_CONSOLE_PORT="$(node - <<'NODE'
const net = require("node:net");
const server = net.createServer();
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(String(server.address().port));
  server.close();
});
NODE
)"
export COMMONS_TLS_PROXY_PORT="$(node - <<'NODE'
const net = require("node:net");
const server = net.createServer();
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(String(server.address().port));
  server.close();
});
NODE
)"
export COMMONS_CONSOLE_PUBLIC_ORIGIN="https://127.0.0.1:${COMMONS_TLS_PROXY_PORT}"

compose() {
  docker compose -f "$COMPOSE_FILE" "$@"
}

wait_ready() {
  local deadline=$((SECONDS + 60))
  until node -e "fetch('http://127.0.0.1:${COMMONS_CONSOLE_PORT}/readyz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; do
    if (( SECONDS >= deadline )); then
      compose ps
      compose logs --no-color --tail=100 relay console
      return 1
    fi
    sleep 1
  done
}

compose build relay console
compose up --detach relay console
wait_ready

[[ "$(compose exec -T relay node -p 'process.getuid()')" == "1000" ]]
[[ "$(compose exec -T console node -p 'process.getuid()')" == "1000" ]]
[[ -z "$(compose port relay 8766 2>/dev/null || true)" ]]
node -e "Promise.all([
  fetch('http://127.0.0.1:${COMMONS_CONSOLE_PORT}/healthz'),
  fetch('http://127.0.0.1:${COMMONS_CONSOLE_PORT}/readyz'),
  fetch('http://127.0.0.1:${COMMONS_CONSOLE_PORT}/app/')
]).then(async ([health, ready, app]) => {
  if (!health.ok || !ready.ok || !app.ok || !(await app.text()).includes('<div id=\"root\"></div>')) process.exit(1);
}).catch(() => process.exit(1))"

export COMMONS_TLS_CERT_FILE="$TEMPORARY/tls-cert.pem"
export COMMONS_TLS_KEY_FILE="$TEMPORARY/tls-key.pem"
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj "/CN=localhost" \
  -keyout "$COMMONS_TLS_KEY_FILE" \
  -out "$COMMONS_TLS_CERT_FILE" >/dev/null 2>&1
chmod 0600 "$COMMONS_TLS_KEY_FILE"
node "$SELF_HOSTING_DIRECTORY/tls-smoke-proxy.mjs" > "$TEMPORARY/tls-proxy.log" 2>&1 &
TLS_PROXY_PID=$!
TLS_PROXY_PORT="$COMMONS_TLS_PROXY_PORT" node - <<'NODE'
const https = require("node:https");
const deadline = Date.now() + 15_000;
const request = () => new Promise((resolve, reject) => {
  https.get({host: "127.0.0.1", path: "/readyz", port: Number(process.env.TLS_PROXY_PORT), rejectUnauthorized: false}, (response) => {
    response.resume();
    response.once("end", () => response.statusCode === 200 ? resolve() : reject(new Error(`TLS proxy returned ${response.statusCode}`)));
  }).once("error", reject);
});
(async () => {
  for (;;) {
    try {
      await request();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
NODE

CONSOLE_TOKEN_FILE="$COMMONS_CONSOLE_TOKEN_FILE" TLS_PROXY_PORT="$COMMONS_TLS_PROXY_PORT" node - <<'NODE'
const {readFileSync} = require("node:fs");
const https = require("node:https");
const token = readFileSync(process.env.CONSOLE_TOKEN_FILE, "utf8").trim();
const port = Number(process.env.TLS_PROXY_PORT);

function request({body, headers = {}, method, path}) {
  return new Promise((resolve, reject) => {
    const outgoing = https.request({
      headers,
      host: "127.0.0.1",
      method,
      path,
      port,
      rejectUnauthorized: false,
    }, (response) => {
      let responseBody = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        responseBody += chunk;
      });
      response.once("end", () => resolve({
        body: responseBody,
        headers: response.headers,
        statusCode: response.statusCode,
      }));
    });
    outgoing.setTimeout(10_000, () => outgoing.destroy(new Error(`${path} timed out`)));
    outgoing.once("error", reject);
    if (body) outgoing.write(body);
    outgoing.end();
  });
}

function cookieAttributes(setCookie) {
  const [cookie, ...parts] = setCookie.split(";").map((part) => part.trim());
  return {
    attributes: new Map(parts.map((part) => {
      const separator = part.indexOf("=");
      return separator < 0
        ? [part.toLowerCase(), ""]
        : [part.slice(0, separator).toLowerCase(), part.slice(separator + 1)];
    })),
    cookie,
  };
}

(async () => {
  const body = JSON.stringify({token});
  const login = await request({
    body,
    headers: {
      "Content-Length": String(Buffer.byteLength(body)),
      "Content-Type": "application/json",
    },
    method: "POST",
    path: "/v1/console/session",
  });
  if (login.statusCode !== 200) {
    throw new Error(`TLS Console login failed with ${login.statusCode}`);
  }
  const setCookies = login.headers["set-cookie"];
  if (!Array.isArray(setCookies) || setCookies.length !== 1) {
    throw new Error("TLS Console login did not return exactly one session cookie");
  }
  const {attributes, cookie} = cookieAttributes(setCookies[0]);
  if (!cookie.startsWith("commons_console_session=") || cookie.endsWith("=")) {
    throw new Error("TLS Console login returned an invalid session cookie");
  }
  if (
    attributes.get("path") !== "/"
    || !attributes.has("httponly")
    || !attributes.has("secure")
    || attributes.get("samesite")?.toLowerCase() !== "strict"
  ) {
    throw new Error("TLS Console session cookie is missing required safety attributes");
  }
  const maxAge = Number(attributes.get("max-age"));
  if (!Number.isSafeInteger(maxAge) || maxAge <= 0) {
    throw new Error("TLS Console session cookie has an invalid lifetime");
  }

  const overview = await request({
    headers: {Cookie: cookie},
    method: "GET",
    path: "/v1/console/overview",
  });
  if (overview.statusCode !== 200) {
    throw new Error(`authenticated TLS Console request failed with ${overview.statusCode}`);
  }
  const payload = JSON.parse(overview.body);
  if (payload.workspace?.id !== process.env.COMMONS_WORKSPACE_ID) {
    throw new Error("authenticated TLS Console request returned the wrong workspace");
  }
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
NODE

RELAY_TOKEN_FILE="$COMMONS_RELAY_TOKEN_FILE" CONSOLE_PORT="$COMMONS_CONSOLE_PORT" STATE_FILE="$TEMPORARY/state.json" node - <<'NODE'
const {readFileSync, writeFileSync} = require("node:fs");
const token = readFileSync(process.env.RELAY_TOKEN_FILE, "utf8").trim();
const origin = `http://127.0.0.1:${process.env.CONSOLE_PORT}`;
const headers = {
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  "X-Commons-Project": "m114-smoke",
};
async function post(path, body) {
  const response = await fetch(`${origin}${path}`, {method: "POST", headers, body: JSON.stringify(body)});
  if (!response.ok) throw new Error(`${path} failed with ${response.status}`);
  return response.json();
}
(async () => {
  const agent = await post("/v1/agents/register", {
    runtime: "codex",
    user_name: "Smoke",
    handle: "smoke-self-hosting",
  });
  const before = await post("/v1/messages", {
    sender_agent_id: agent.agent_id,
    recipient: "broadcast",
    message_type: "status",
    body: "before-backup-marker",
  });
  writeFileSync(process.env.STATE_FILE, JSON.stringify({agent_id: agent.agent_id, before: before.message_id}));
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
NODE

RELAY_CONTAINER_ID="$(compose ps -q relay)"
compose exec -T relay sh -euc '
  children="$(cat /proc/1/task/1/children)"
  set -- $children
  [ "$#" -eq 1 ]
  kill -KILL "$1"
' >/dev/null 2>&1 || true
wait_ready
[[ "$(compose ps --format json relay | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const x=JSON.parse(d);process.stdout.write(String((Array.isArray(x)?x[0]:x).Health))})')" == "healthy" ]]
COMMONS_SMOKE_CRASH_RESTART_COUNT="$(docker inspect --format '{{.RestartCount}}' "$RELAY_CONTAINER_ID")"
[[ "$COMMONS_SMOKE_CRASH_RESTART_COUNT" -ge 1 ]]

RELAY_TOKEN_FILE="$COMMONS_RELAY_TOKEN_FILE" CONSOLE_PORT="$COMMONS_CONSOLE_PORT" STATE_FILE="$TEMPORARY/state.json" node - <<'NODE'
const {readFileSync, writeFileSync} = require("node:fs");
const token = readFileSync(process.env.RELAY_TOKEN_FILE, "utf8").trim();
const state = JSON.parse(readFileSync(process.env.STATE_FILE, "utf8"));
fetch(`http://127.0.0.1:${process.env.CONSOLE_PORT}/v1/messages`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-Commons-Project": "m114-smoke",
  },
  body: JSON.stringify({
    sender_agent_id: state.agent_id,
    recipient: "broadcast",
    message_type: "status",
    body: "after-crash-recovery-marker",
  }),
}).then(async (response) => {
  if (!response.ok) throw new Error(`post-crash write failed with ${response.status}`);
  const message = await response.json();
  writeFileSync(process.env.STATE_FILE, JSON.stringify({...state, crash: message.message_id}));
}).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
NODE

compose --profile tools run --rm backup >/dev/null
RELAY_TOKEN_FILE="$COMMONS_RELAY_TOKEN_FILE" CONSOLE_PORT="$COMMONS_CONSOLE_PORT" STATE_FILE="$TEMPORARY/state.json" node - <<'NODE'
const {readFileSync, writeFileSync} = require("node:fs");
const token = readFileSync(process.env.RELAY_TOKEN_FILE, "utf8").trim();
const state = JSON.parse(readFileSync(process.env.STATE_FILE, "utf8"));
fetch(`http://127.0.0.1:${process.env.CONSOLE_PORT}/v1/messages`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "X-Commons-Project": "m114-smoke",
  },
  body: JSON.stringify({
    sender_agent_id: state.agent_id,
    recipient: "broadcast",
    message_type: "status",
    body: "after-backup-marker",
  }),
}).then(async (response) => {
  if (!response.ok) throw new Error(`post-backup write failed with ${response.status}`);
  const message = await response.json();
  writeFileSync(process.env.STATE_FILE, JSON.stringify({...state, after: message.message_id}));
}).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
NODE
compose stop --timeout 15 console relay
[[ "$(compose ps --all --format json relay | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const x=JSON.parse(d);process.stdout.write(String((Array.isArray(x)?x[0]:x).ExitCode))})')" == "0" ]]
compose --profile tools run --rm restore >/dev/null
compose up --detach relay console
wait_ready
RELAY_TOKEN_FILE="$COMMONS_RELAY_TOKEN_FILE" CONSOLE_PORT="$COMMONS_CONSOLE_PORT" STATE_FILE="$TEMPORARY/state.json" node - <<'NODE'
const {readFileSync} = require("node:fs");
const token = readFileSync(process.env.RELAY_TOKEN_FILE, "utf8").trim();
const state = JSON.parse(readFileSync(process.env.STATE_FILE, "utf8"));
const origin = `http://127.0.0.1:${process.env.CONSOLE_PORT}`;
const headers = {Authorization: `Bearer ${token}`, "X-Commons-Project": "m114-smoke"};
const archive = (messageId) => fetch(
  `${origin}/v1/messages/${messageId}?project_id=m114-smoke&agent_id=${state.agent_id}`,
  {headers},
);
(async () => {
  const before = await archive(state.before);
  const beforeBody = await before.json();
  if (!before.ok || beforeBody.body !== "before-backup-marker") {
    throw new Error("pre-backup message was not restored");
  }
  const crash = await archive(state.crash);
  const crashBody = await crash.json();
  if (!crash.ok || crashBody.body !== "after-crash-recovery-marker") {
    throw new Error("post-crash message was not restored");
  }
  const after = await archive(state.after);
  const afterBody = await after.json();
  if (after.ok || afterBody.error_code !== "message_not_found") {
    throw new Error("post-backup message survived restore");
  }
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
NODE
compose stop --timeout 15 console relay
[[ "$(compose ps --all --format json console | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const x=JSON.parse(d);process.stdout.write(String((Array.isArray(x)?x[0]:x).ExitCode))})')" == "0" ]]

export COMMONS_SMOKE_RELAY_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$COMMONS_RELAY_IMAGE")"
export COMMONS_SMOKE_CONSOLE_IMAGE_ID="$(docker image inspect --format '{{.Id}}' "$COMMONS_CONSOLE_IMAGE")"
export COMMONS_SMOKE_CRASH_RESTART_COUNT
export COMMONS_SMOKE_ELAPSED_SECONDS="$(( $(date +%s) - SMOKE_STARTED_AT ))"
node - <<'NODE'
const {readFileSync} = require("node:fs");
const manifest = JSON.parse(readFileSync(`${process.env.COMMONS_BUILD_CONTEXT}/artifact-manifest.json`, "utf8"));
process.stdout.write(`${JSON.stringify({
  ok: true,
  package: manifest.package.identity.package,
  package_sha256: manifest.package.sha256,
  source_commit: manifest.source.commit,
  relay_image_id: process.env.COMMONS_SMOKE_RELAY_IMAGE_ID,
  console_image_id: process.env.COMMONS_SMOKE_CONSOLE_IMAGE_ID,
  non_root: true,
  relay_private: true,
  tls_proxy: true,
  relay_crash_restart_count: Number(process.env.COMMONS_SMOKE_CRASH_RESTART_COUNT),
  graceful_shutdown: true,
  backup_restore: true,
  pre_backup_state_restored: true,
  post_backup_state_removed: true,
  elapsed_seconds: Number(process.env.COMMONS_SMOKE_ELAPSED_SECONDS),
})}\n`);
NODE
printf '%s\n' "M11.4 self-hosting smoke passed."
