---
description: Run a single swarm lifecycle tick now (discover -> reconcile -> apply-intents -> next -> one run per feature). The server does it; this only asks for one.
---

# /swarm-tick

Advance the swarm by exactly **one** lifecycle tick. The tick is a deterministic
loop inside the swarm server (`ui/server/dispatch.ts`) — not an agent, and not
something you orchestrate yourself. The server already runs it on
`schedules.tick.interval`; this command asks for one right away.

From the repo root, run:

```bash
npm run --silent tick
```

It calls `POST /api/tick` on the running server (address and token come from
the config and `.swarm/server-token`), waits for the tick's first round of
dispatches and prints the summary. If the server is not running, start it
(`npm start`) — there is no tick without it. Do NOT fall back to doing the
steps yourself or to starting specialist agents: report the error instead.

What the server does in a tick:

1. **Discover** — one small agent run (`tracker-discovery`) lists the tracker
   issues assigned to the user — and, while the team backlog module is on,
   the team's backlog — and pipes them to `npx tsx engine/cli.ts reconcile`.
   It is an agent run because
   external systems are reached through MCP only. A failed discovery does not
   stop the tick. `npm run --silent tick -- --no-discover` skips it.
2. **Apply intents** — `engine/cli.ts apply-intents` (answers, approvals,
   claims… queued from the UI or the `/swarm-answer`, `/swarm-approve`
   commands), then one `tracker-sync` run per pending tracker write-back.
3. **Next** — `engine/cli.ts next` says which agent, if any, each feature
   needs. What works each stage, and where it leads, is config `workflow.stages`.
4. **Dispatch** — one independent run per feature with a next agent
   (`step:<KEY>`), at most `runs.maxConcurrentSteps` at a time; the rest wait
   and start as runs finish. Gated, blocked, terminal and leased features are
   never dispatched. Each specialist writes its result through the engine CLI;
   the stage it leaves the feature in is the hand-off to the next one.

The tick is idempotent: re-running it when nothing changed only repeats the
discovery.
