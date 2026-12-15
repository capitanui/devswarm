#!/usr/bin/env bash
# PreToolUse hook (Bash) for headless swarm runs: refuses git pushes that can
# clobber shared history — a plain force push (use --force-with-lease) or a push
# to master/main. Only applies inside swarm runs (SWARM_RUN_ID is set by
# ui/server/runs.ts), so interactive sessions in this repo are unaffected.
# Exit 2 = block the tool call; stderr is shown to the agent.
#
# This is the Claude Code layer. The same rules are enforced for every harness
# by scripts/push-guard (git hooks every run gets through its environment, plus
# a `git` wrapper first on PATH), which does not depend on hooks of the agent CLI.
[ -z "${SWARM_RUN_ID:-}" ] && exit 0

# The command of the tool call, from the hook's JSON on stdin: jq when it is installed, else Node (always here).
if command -v jq >/dev/null 2>&1; then
  cmd=$(jq -r '.tool_input.command // ""' 2>/dev/null) || exit 0
else
  cmd=$(node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).tool_input?.command??""))}catch{process.exit(1)}})' 2>/dev/null) || exit 0
fi
deny() { echo "Blocked by the swarm push guard: $1. Push only the feature branch, with --force-with-lease if a rewrite is needed." >&2; exit 2; }

# Each `git [-C dir] push ...` segment, up to the next ; & | or newline.
while IFS= read -r seg; do
  [ -z "$seg" ] && continue
  if grep -qE -- '--force([^-]|$)|[[:space:]]-[a-zA-Z]*f[a-zA-Z]*([[:space:]]|$)|[[:space:]]\+[^[:space:]]' <<<"$seg"; then
    deny "force push without --force-with-lease"
  fi
  if grep -qE '([[:space:]]|:)(refs/heads/)?(master|main)([[:space:]]|$)' <<<"$seg"; then
    deny "push to master/main"
  fi
done < <(grep -oE 'git([[:space:]]+-C[[:space:]]+[^[:space:]]+)?[[:space:]]+push[^;&|]*' <<<"$cmd")
exit 0
