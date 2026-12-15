#!/usr/bin/env bash
# Install the push guard's pre-push hook into a repository (or a worktree's
# repository): scripts/push-guard/install.sh <path-to-checkout>
#
# Only needed for runs the swarm server does not start itself; runs
# started by the server already get the hook through their environment
# (core.hooksPath). The hook only acts inside swarm runs (SWARM_RUN_ID set), so your
# own pushes from that repository are not affected.
#
# An existing pre-push hook is never overwritten: add a call to
# scripts/push-guard/hooks/pre-push to it by hand instead.
set -euo pipefail

target="${1:-}"
[ -n "$target" ] || { echo "usage: $0 <path-to-checkout>" >&2; exit 2; }
src="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/hooks/pre-push"
hooks="$(git -C "$target" rev-parse --path-format=absolute --git-path hooks)"
dest="$hooks/pre-push"

if [ -e "$dest" ] && ! cmp -s "$src" "$dest"; then
  echo "$dest exists and is a different hook — not overwriting it. Call $src from it instead." >&2
  exit 1
fi
mkdir -p "$hooks"
cp "$src" "$dest"
chmod +x "$dest"
echo "installed $dest"
