#!/usr/bin/env bash
#
# Install all dependencies of the swarm: the root engine toolchain plus the two
# UI packages (server and client). Run from anywhere; paths are resolved
# relative to this script.
#
# Usage:
#   ./scripts/install.sh
#
# (Make it executable once with: chmod +x scripts/install.sh)
set -euo pipefail

# Resolve the repo root from this script's location so cwd doesn't matter.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "==> Installing root (engine) dependencies in ${ROOT}"
npm --prefix "${ROOT}" install

# The list of installed packs (packs/index.ts) is generated, not committed. `npm install` writes it (postinstall);
# it is written again here so that the checkout is complete whatever npm was told to skip.
echo "==> Listing the installed packs (packs/index.ts)"
(cd "${ROOT}" && npx --no-install tsx scripts/gen-pack-registry.ts)

echo "==> Installing UI server dependencies"
npm --prefix "${ROOT}/ui/server" install

echo "==> Installing UI client dependencies"
npm --prefix "${ROOT}/ui/client" install

echo "==> Done. Next: start everything with 'npm start' and open the address it prints (http://localhost:5173 unless"
echo "    SWARM_CLIENT_PORT or server.clientPort in the swarm config says otherwise)."
echo "    On a fresh install the control panel opens the setup wizard (harness, connectors, a project, status map)."
echo "    The same checklist in a terminal: npx tsx engine/cli.ts onboarding"
