---
description: Run the PR-sync job once — reconcile PR status with {{codeHost}}, advance merged features to testing, and flush pending {{tracker}} write-backs.
---

# /swarm-pr-sync

Run a single pass of the background **pr-sync** job by hand (the UI server also
fires this hourly). It keeps the board and {{tracker}} in sync with {{codeHost}} without
opening or merging any PRs itself.

Delegate the whole pass to the **pr-sync** agent, running from the repo root
(`{{swarmRoot}}`). It will:

1. List features (`npx tsx engine/cli.ts features`).
2. For each feature that a stage holds for its pull requests ({{prStageIds}}),
   refresh each repo's `prStatus` from {{codeHost}}; if ALL PRs are merged, hand
   it on to the stage that one leads to (the engine queues the mapped {{tracker}} status).
3. Flush every row of `npx tsx engine/cli.ts tracker-pending` — {{tracker}} status
   moves and claim assignments — recording each `trackerSync` outcome.

Keep it to one bounded pass, then stop. The pass is idempotent.
