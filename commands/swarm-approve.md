---
description: Approve a feature's pending post-analysis gate by enqueuing an 'approve' intent into the swarm inbox.
argument-hint: <KEY> [note]
---

# /swarm-approve

> **Dependency:** this command requires the engine CLI to expose an
> `enqueue <intentJson>` subcommand
> (`npx tsx engine/cli.ts enqueue '<json>'`) that writes the given intent to
> `.swarm/inbox/<ts>-<id>.json` via `enqueueIntent`. The builder of
> `engine/cli.ts` (ENGINE) must add this. Until `enqueue` exists, this command
> cannot run — `apply-intents` only **drains** the inbox; the UI server enqueues
> via POST, and the CLI needs `enqueue` for the same.

Approve the pending approval gate on a feature that waits at a gate or a
sign-off. Applied on the next `/swarm-tick` (`apply-intents`): the gate's
`status` becomes `approved` with `decidedAt`, and the feature moves on to the
stage the gate guards (the gate's `stage`).

## Arguments

`$ARGUMENTS` is: `<KEY> [note...]`

- `<KEY>` — the feature key, e.g. `PROJ-123`.
- `[note...]` — optional free-text approval note (the rest of the line).

## Steps

1. Parse the first token as `KEY`; the remainder (if any) is the `note`.
2. Find the feature's **pending** gate:
   `npx tsx engine/cli.ts feature <KEY>` and pick the gate where
   `status === "pending"`. Capture
   its `id` as `gateId`. If the feature has no pending gate, tell the user
   there is nothing to approve.
3. Enqueue the intent (include `note` only if provided):
   ```bash
   npx tsx engine/cli.ts enqueue '{"kind":"approve","key":"<KEY>","gateId":"<gateId>","note":"<note>"}'
   ```
4. Confirm the approval is queued. To apply immediately, run `/swarm-tick` (or
   `npx tsx engine/cli.ts apply-intents`). Mention that to instead reject the
   gate (sending the feature back to the gate's `onReject` stage), they'd enqueue a `reject`
   intent of the same shape.
