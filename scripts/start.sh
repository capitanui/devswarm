#!/usr/bin/env bash
#
# Start every component of the swarm in one command:
#
#   1. backend   — UI server (Fastify API + SSE over .swarm/, background jobs)
#   2. frontend  — Vite + React control panel
#   3. modules   — the separate process of each optional module that has one,
#                  while the module is switched on and has the settings it
#                  needs (the Slack bot is one: Settings → Slack). A module
#                  switched on, or set up, while the swarm runs is started
#                  then; one switched off is stopped. No restart is needed.
#
# All run in the foreground with prefixed logs; Ctrl-C stops everything. If a
# module's process dies the UI keeps running and the process is started again
# after a few seconds (waiting longer each time it dies soon after its start,
# up to a minute); if the backend or frontend dies, everything is torn down.
#
# Usage:
#   ./scripts/start.sh                # start everything (npm start does the same)
#   ./scripts/start.sh --no-slack     # skip a module's process: --no-<module id> (for the Slack bot also SLACK=0)
#   ./scripts/start.sh --kill-agents  # on Ctrl-C also kill running agent runs (or KILL_AGENTS=1)
#
# Settings → Server → Restart (or POST /api/server/restart) asks this script to
# stop the server, the control panel and the module processes and start again
# from the top, with the options and environment it was first given — so a port,
# a module or a pack saved since then takes effect. Agent runs keep running.
#
# By default Ctrl-C leaves running agent runs (detached harness processes) alone: they
# finish on their own and the next start adopts them. Ones that die anyway are
# resumed by the server's recovery sweeper.
#   PORT=8080 ./scripts/start.sh      # override backend port (default: server.port in the swarm config; the Vite proxy and the Slack bot follow it)
#   HOST=0.0.0.0 ./scripts/start.sh   # listen on all interfaces (default 127.0.0.1; the API token is still required)
#   TICK_INTERVAL_MS=0 ./scripts/start.sh   # any server env var passes through
#   SWARM_CLIENT_PORT=5180 ./scripts/start.sh        # frontend port (default: server.clientPort in the swarm config, else 5173)
#   SWARM_DATA_DIR=~/swarm-data ./scripts/start.sh   # keep the data (.swarm/: config, features, logs, token) outside the checkout
#
# Runs under bash 3.2+ on macOS and Linux (and WSL). Besides Node it needs only
# POSIX `ps`; `lsof`, `pgrep` and `curl` are used when present and have fallbacks.
#
# (Make it executable once with: chmod +x scripts/start.sh)
set -euo pipefail

# What this script was started with, before it sets anything: a restart asked for from the control panel starts it
# again with exactly these, so a value it derived from the config last time (a port) is read from the config again.
START_ARGS=("$@")
START_ENV_NAMES="PORT SWARM_CLIENT_PORT SWARM_DATA_DIR SWARM_ROOT SWARM_FROM_CONFIG SWARM_MODULE_SUPERVISOR SWARM_RESTART_FILE"
for v in ${START_ENV_NAMES}; do
  if eval "[ -n \"\${${v}+x}\" ]"; then eval "START_SET_${v}=1; START_VAL_${v}=\"\${${v}}\""; else eval "START_SET_${v}=0"; fi
done

# Resolve the repo root from this script's location so cwd doesn't matter.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${ROOT}"

# Backend port: PORT if set, else `server.port` from the swarm config (resolved below, once Node is checked).
BACKEND_PORT="${PORT:-}"
# Frontend port: SWARM_CLIENT_PORT if set, else `server.clientPort` from the swarm config, else 5173 (resolved below).
CLIENT_PORT="${SWARM_CLIENT_PORT:-}"
# The data directory (it holds .swarm/): SWARM_DATA_DIR, else its earlier name SWARM_ROOT, else the checkout.
DATA_DIR="${SWARM_DATA_DIR:-${SWARM_ROOT:-${ROOT}}}"
case "${DATA_DIR}" in "~"|"~/"*) DATA_DIR="${HOME}${DATA_DIR#\~}" ;; esac
export SWARM_DATA_DIR="${DATA_DIR}" SWARM_ROOT="${DATA_DIR}"
# Module ids whose process is not started, space-separated with a space on both ends.
SKIP_MODULES=" "
[ "${SLACK:-1}" = "0" ] && SKIP_MODULES="${SKIP_MODULES}slack "
KILL_AGENTS="${KILL_AGENTS:-0}"
for arg in "$@"; do
  case "${arg}" in
    --kill-agents) KILL_AGENTS=1 ;;
    -h|--help) sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --no-?*) SKIP_MODULES="${SKIP_MODULES}${arg#--no-} " ;;
    *) echo "unknown option: ${arg} (try --help)" >&2; exit 2 ;;
  esac
done

# --- Preflight ---------------------------------------------------------------
fail() { echo "✗ $*" >&2; exit 1; }

command -v node >/dev/null || fail "Node.js is not installed (need 20+)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "${NODE_MAJOR}" -ge 20 ] || fail "Node.js 20.19+ required (found $(node -v))."

[ -f "${DATA_DIR}/.swarm/config.json" ] || echo "⚠ ${DATA_DIR}/.swarm/config.json missing — starting on built-in defaults. Open the control panel: the setup wizard walks through what is needed."

# Auto-install if dependencies are missing anywhere.
if [ ! -d "${ROOT}/node_modules" ] \
  || [ ! -d "${ROOT}/ui/server/node_modules" ] \
  || [ ! -d "${ROOT}/ui/client/node_modules" ]; then
  echo "==> Dependencies missing — running install first"
  "${SCRIPT_DIR}/install.sh"
fi

# The list of installed packs (packs/index.ts) describes this checkout and is not committed: write it from the
# directories under packs/ before anything loads the engine: every pack put there is found by this, with no other step.
npx --no-install tsx "${ROOT}/scripts/gen-pack-registry.ts" --quiet || fail "could not write packs/index.ts (the list of installed packs)."

# The config is validated here, so a broken file stops the start with the reason.
swarm_config() { npx --no-install tsx "${ROOT}/engine/cli.ts" config "$1"; }
npx --no-install tsx "${ROOT}/engine/cli.ts" config-check >/dev/null || fail "the swarm config is invalid (see above)."
# Ports taken from the config are exported for the processes started below; SWARM_FROM_CONFIG names them, so the
# server can tell them from ports the environment fixes (Settings → Server says which is in effect).
FROM_CONFIG=""
if [ -z "${BACKEND_PORT}" ]; then BACKEND_PORT="$(swarm_config server.port)"; FROM_CONFIG="PORT"; fi
if [ -z "${CLIENT_PORT}" ]; then CLIENT_PORT="$(swarm_config server.clientPort 2>/dev/null || true)"; CLIENT_PORT="${CLIENT_PORT:-5173}"; FROM_CONFIG="${FROM_CONFIG:+${FROM_CONFIG} }SWARM_CLIENT_PORT"; fi
[ "${BACKEND_PORT}" != "${CLIENT_PORT}" ] || fail "the server and the control panel are both set to port ${BACKEND_PORT} — give them different ports (server.port / server.clientPort in ${DATA_DIR}/.swarm/config.local.json, or PORT / SWARM_CLIENT_PORT)."
export SWARM_CLIENT_PORT="${CLIENT_PORT}"
export SWARM_FROM_CONFIG="${FROM_CONFIG}"
# The separate processes of the modules that are on, one per line (engine/module-processes.ts):
#   id|entry|ready|            start it
#   id|entry|waiting|<reason>  not yet: say what is missing
# Asked of the engine once here; from then on the server keeps the same list current in a file, which the
# supervising loop at the bottom follows — so a module switched on or set up in Settings is started without a restart.
MODULE_PROCESSES="$(npx --no-install tsx "${ROOT}/engine/cli.ts" module-processes)"
MODULE_PROCESSES_FILE="${DATA_DIR}/.swarm/module-processes"
rm -f "${MODULE_PROCESSES_FILE}"   # a list left by an earlier run says nothing about this one
# Tells the server that something here starts and stops the module processes it lists.
export SWARM_MODULE_SUPERVISOR=1
# The server writes this file to ask for a restart (Settings → Server → Restart); the loop at the bottom acts on it.
export SWARM_RESTART_FILE="${DATA_DIR}/.swarm/restart-requested"
rm -f "${SWARM_RESTART_FILE}"   # a request left by an earlier run is not one for this run

# Pids listening on a TCP port, one per line (empty when none, or when no tool here can tell).
port_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti ":$1" -sTCP:LISTEN 2>/dev/null || true
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnpH "sport = :$1" 2>/dev/null | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | sort -u
  elif command -v fuser >/dev/null 2>&1; then
    fuser "$1/tcp" 2>/dev/null | tr -s ' ' '\n' | grep -E '^[0-9]+$' || true
  fi
}
# Whether an http address answers with a success status.
http_ok() {
  if command -v curl >/dev/null 2>&1; then curl -sf "$1" >/dev/null 2>&1
  else node -e 'fetch(process.argv[1]).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))' "$1" >/dev/null 2>&1
  fi
}
# Direct children of a process, one pid per line.
children_of() {
  if command -v pgrep >/dev/null 2>&1; then pgrep -P "$1" 2>/dev/null || true
  else ps -e -o pid= -o ppid= 2>/dev/null | awk -v p="$1" '$2 == p { print $1 }'
  fi
}

# Ports that are taken (engine/start-ports.ts): this swarm already running stops the start, saying where it is; a
# default port another program holds moves to the next free one, saved in this machine's config so the address stays;
# a port someone chose (PORT / SWARM_CLIENT_PORT, server.port / server.clientPort) stops the start, with a free one to use.
CHOSEN_PORTS="$(npx --no-install tsx "${ROOT}/engine/cli.ts" start-ports --port "${BACKEND_PORT}" --client-port "${CLIENT_PORT}" --from-config "${FROM_CONFIG}")" || fail "the swarm was not started (see above)."
read -r BACKEND_PORT CLIENT_PORT <<EOF_PORTS
${CHOSEN_PORTS}
EOF_PORTS
export SWARM_CLIENT_PORT="${CLIENT_PORT}"

# --- Process management ------------------------------------------------------
CORE_PIDS=()
ALL_PIDS=()

# Is this a headless agent run? The server spawns the harness CLI detached, so
# it leads its own process group — which nothing else below this script does.
is_agent_run() {
  local pid="$1"
  [ "$(ps -o pgid= -p "${pid}" 2>/dev/null | tr -d ' ')" = "${pid}" ] && [ "${pid}" != "$$" ]
}

# Recursively kill a process and all of its descendants (npm spawns
# grandchildren — tsx, vite, node — that a plain `kill` would orphan). Agent
# runs are spared unless KILL_AGENTS=1.
kill_tree() {
  local pid="$1"
  if [ "${KILL_AGENTS}" != "1" ] && is_agent_run "${pid}"; then
    return
  fi
  for child in $(children_of "${pid}"); do
    kill_tree "${child}"
  done
  kill "${pid}" 2>/dev/null || true
}

cleanup() {
  trap - EXIT INT TERM
  echo ""
  echo "==> Shutting down the swarm..."
  for pid in "${ALL_PIDS[@]}"; do
    kill_tree "${pid}"
  done
  # Fallback: free the ports in case a grandchild re-parented away from us.
  for port in "${BACKEND_PORT}" "${CLIENT_PORT}"; do
    for pid in $(port_pids "${port}"); do
      kill "${pid}" 2>/dev/null || true
    done
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM

# Stop everything this run started (never agent runs) and start this script again with what it was first given.
restart_swarm() {
  echo ""
  echo "==> Restart asked for from the control panel."
  KILL_AGENTS=0
  cleanup
  for v in ${START_ENV_NAMES}; do
    if eval "[ \"\${START_SET_${v}}\" = 1 ]"; then eval "export ${v}=\"\${START_VAL_${v}}\""; else unset "${v}"; fi
  done
  echo "==> Starting again."
  exec bash "${ROOT}/scripts/start.sh" ${START_ARGS[@]+"${START_ARGS[@]}"}
}

# Run a command in the background with every output line prefixed by its
# component name. The subshell makes $! a parent of both the command and the
# prefixer, so kill_tree reaches the real process.
run_prefixed() {
  local name="$1"; shift
  ( "$@" 2>&1 | while IFS= read -r line; do printf '[%-8s] %s\n' "${name}" "${line}"; done ) &
}

# The frontend proxy and the Slack bot read the same PORT/HOST to find the backend.
export PORT="${BACKEND_PORT}"
echo "==> Starting backend (UI server) on http://127.0.0.1:${BACKEND_PORT}"
# SWARM_DATA_DIR (exported above) tells the server which .swarm/ store to bridge to.
PORT="${BACKEND_PORT}" \
  run_prefixed backend npm --prefix "${ROOT}/ui/server" run --silent dev
CORE_PIDS+=($!); ALL_PIDS+=($!)

echo "==> Starting frontend (Vite client) on http://localhost:${CLIENT_PORT}"
run_prefixed frontend npm --prefix "${ROOT}/ui/client" run --silent dev
CORE_PIDS+=($!); ALL_PIDS+=($!)

# Module processes. One that is off in the config (modules.<id>.enabled) is not in the list at all.
MODULE_PIDS=()
MODULE_NAMES=()
MODULE_STARTED=()   # when each was started, in seconds since this script began ($SECONDS)
WAITED_FOR_BACKEND=0
# The list last acted on, and when to act on it again because a module's process died (0 = nothing pending).
CURRENT_MODULE_LIST=""
MODULE_RESTART_AT=0
# A module's process that ran at least this long before dying is started again after the shortest wait.
MODULE_STABLE_S=60

# Say something about a module once: the same line is not repeated each time the list is read again.
module_note() {
  local key msg last
  key="MODULE_NOTE_$(printf '%s' "$1" | tr -c 'A-Za-z0-9' '_')"
  msg="$2"
  eval "last=\"\${${key}:-}\""
  if [ "${last}" != "${msg}" ]; then
    eval "${key}=\"\${msg}\""
    if [ -n "${msg}" ]; then echo "==> ${msg}"; fi
  fi
}

# The pid of a module's process when it is running; empty otherwise.
module_pid() {
  local i=0
  while [ "${i}" -lt "${#MODULE_NAMES[@]}" ]; do
    if [ "${MODULE_NAMES[$i]}" = "$1" ] && [ -n "${MODULE_PIDS[$i]}" ] && kill -0 "${MODULE_PIDS[$i]}" 2>/dev/null; then
      echo "${MODULE_PIDS[$i]}"
      return 0
    fi
    i=$((i + 1))
  done
  return 0
}

# Bring the running module processes in line with a list: start what is ready and not running, stop what is
# no longer listed (its module was switched off). A process whose settings became incomplete is left to itself.
reconcile_modules() {
  local listed=" " mod_id mod_entry mod_state mod_reason i
  CURRENT_MODULE_LIST="$1"
  while IFS='|' read -r mod_id mod_entry mod_state mod_reason; do
    [ -n "${mod_id}" ] || continue
    case "${mod_id}" in "#"*) continue ;; esac
    listed="${listed}${mod_id} "
    case "${SKIP_MODULES}" in
      *" ${mod_id} "*) module_note "${mod_id}" "${mod_id} skipped (--no-${mod_id})"; continue ;;
    esac
    if [ -n "$(module_pid "${mod_id}")" ]; then continue; fi
    if [ "${mod_state}" != "ready" ]; then
      module_note "${mod_id}" "${mod_id} not started — ${mod_reason:-its settings are not complete}. It starts by itself once that is set."
      continue
    fi
    if [ "${WAITED_FOR_BACKEND}" = "0" ]; then
      # Give the backend a head start; a module's process talks to its API.
      for _ in $(seq 1 30); do
        http_ok "http://127.0.0.1:${BACKEND_PORT}/health" && break
        sleep 1
      done
      WAITED_FOR_BACKEND=1
    fi
    module_note "${mod_id}" ""
    echo "==> Starting ${mod_id} (${mod_entry})"
    run_prefixed "${mod_id}" npx --no-install tsx "${ROOT}/${mod_entry}"
    MODULE_PIDS+=($!); MODULE_NAMES+=("${mod_id}"); MODULE_STARTED+=("${SECONDS}"); ALL_PIDS+=($!)
  done <<EOF_MODULES
$1
EOF_MODULES
  i=0
  while [ "${i}" -lt "${#MODULE_PIDS[@]}" ]; do
    if [ -n "${MODULE_PIDS[$i]}" ]; then
      case "${listed}" in
        *" ${MODULE_NAMES[$i]} "*) ;;
        *)
          echo "==> Stopping ${MODULE_NAMES[$i]} (its module was switched off)"
          kill_tree "${MODULE_PIDS[$i]}"
          MODULE_PIDS[$i]=""
          ;;
      esac
    fi
    i=$((i + 1))
  done
}

# A module's process died by itself: note when to start it again. The wait doubles each time it dies soon
# after its start (5 s, 10 s, 20 s, 40 s, then a minute), so a process that cannot stay up does not spin;
# one that had been running for a while is started again after the shortest wait. Sets RESTART_WAIT (seconds).
module_restart_wait() {
  local key fails ran delay at n
  key="MODULE_FAILS_$(printf '%s' "$1" | tr -c 'A-Za-z0-9' '_')"
  eval "fails=\"\${${key}:-0}\""
  ran=$((SECONDS - $2))
  if [ "${ran}" -ge "${MODULE_STABLE_S}" ]; then fails=0; fi
  delay=5
  n=0
  while [ "${n}" -lt "${fails}" ] && [ "${delay}" -lt 60 ]; do delay=$((delay * 2)); n=$((n + 1)); done
  if [ "${delay}" -gt 60 ]; then delay=60; fi
  eval "${key}=$((fails + 1))"
  at=$((SECONDS + delay))
  if [ "${MODULE_RESTART_AT}" = "0" ] || [ "${at}" -lt "${MODULE_RESTART_AT}" ]; then MODULE_RESTART_AT="${at}"; fi
  RESTART_WAIT="${delay}"
}

reconcile_modules "${MODULE_PROCESSES}"
LAST_MODULE_LIST=""

echo ""
echo "==> The swarm is starting up."
echo "    Frontend: http://localhost:${CLIENT_PORT}   <-- open this in your browser"
echo "    Backend : http://127.0.0.1:${BACKEND_PORT}/health (API needs the token in ${DATA_DIR}/.swarm/server-token)"
[ "${#MODULE_NAMES[@]}" -gt 0 ] && echo "    Modules : ${MODULE_NAMES[*]}"
echo "    Press Ctrl-C to stop everything."
echo ""

# Supervise: a dead backend/frontend stops everything; a dead module process
# is reported and, while its module is still on and set up, started again
# after a short wait. The list of module processes the server keeps is read
# on every round: a change starts or stops what it says (and starts a process
# that had died at once). A restart asked for from the control panel is acted on here too.
# (Polling instead of `wait -n` keeps macOS's bash 3.2 happy.)
while true; do
  if [ -f "${SWARM_RESTART_FILE}" ]; then
    rm -f "${SWARM_RESTART_FILE}"
    restart_swarm
  fi
  for pid in "${CORE_PIDS[@]}"; do
    if ! kill -0 "${pid}" 2>/dev/null; then
      echo "==> A core component exited — stopping the rest."
      exit 1
    fi
  done
  i=0
  while [ "${i}" -lt "${#MODULE_PIDS[@]}" ]; do
    if [ -n "${MODULE_PIDS[$i]}" ] && ! kill -0 "${MODULE_PIDS[$i]}" 2>/dev/null; then
      MODULE_PIDS[$i]=""
      module_restart_wait "${MODULE_NAMES[$i]}" "${MODULE_STARTED[$i]}"
      echo "==> ${MODULE_NAMES[$i]} exited (see its lines above). The UI keeps running; it is started again in ${RESTART_WAIT} s if its module is still on."
    fi
    i=$((i + 1))
  done
  if [ -f "${MODULE_PROCESSES_FILE}" ]; then
    NOW_MODULE_LIST="$(cat "${MODULE_PROCESSES_FILE}" 2>/dev/null || true)"
    if [ -n "${NOW_MODULE_LIST}" ] && [ "${NOW_MODULE_LIST}" != "${LAST_MODULE_LIST}" ]; then
      LAST_MODULE_LIST="${NOW_MODULE_LIST}"
      reconcile_modules "${NOW_MODULE_LIST}"
    fi
  fi
  # A process that died is started again from the list as it is now: not when its module was switched off
  # meanwhile (it is no longer listed) or its settings are no longer complete (it is listed as waiting).
  if [ "${MODULE_RESTART_AT}" != "0" ] && [ "${SECONDS}" -ge "${MODULE_RESTART_AT}" ]; then
    MODULE_RESTART_AT=0
    reconcile_modules "${CURRENT_MODULE_LIST}"
  fi
  sleep 2
done
