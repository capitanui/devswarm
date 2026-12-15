---
description: Print a concise swarm board — features grouped by stage, with blocked items, unanswered questions, and pending gates highlighted.
---

# /swarm-status

Show a quick read-only board of the swarm. Do not mutate any state.

1. From the repo root, dump all features:
   `npx tsx engine/cli.ts features`  (prints a JSON array of `Feature` records).
2. Summarize the array — do the grouping/formatting yourself, do not just paste
   the raw JSON. Produce:

   **By stage** — a count per stage, in the order of the lifecycle. The
   lifecycle of this installation (config `workflow.stages`):

{{workflowStages}}

   A feature whose stage is not in that list is in a stage the workflow no
   longer has: list it under **Not in the workflow** and say it has to be
   moved (the board's Move action, or `set-stage <KEY> <stage> --force`).

   **Blocked on the human** — for every feature whose stage waits on the
   person ({{waitingStages}}), list `KEY — title — stage` and why it's waiting:
   - a question stage: list each unanswered question as
     `[<questionId>] <text>` (a question is unanswered when `answer` is empty).
     Remind the user they can reply with
     `/swarm-answer <KEY> <questionId> <answer>`.
   - a gate or a sign-off: list each `pending` gate (`gates[].status === "pending"`)
     with its `gateId` and `stage`. Remind them to run
     `/swarm-approve <KEY> [note]`.
   - `blocked`: show the latest `error` or the most recent `logs` entry.

   **Failed / Blocked** — list any `failed` or `blocked` features with their `error`;
   note they can be resumed (a `retry` intent re-enters the stage they were on
   before they failed or were stopped).

   **In flight** — for every feature in a stage an agent works,
   show `KEY — stage`, the touched `repos`, and per-repo `work[]`
   (`repo: branch → prUrl (prStatus)`), plus the latest `testRuns` result or
   `metrics.healthy` when present. A cross-repo feature lists each repo's PR.

Keep it tight and scannable. Highlight anything needing human action at the top.
