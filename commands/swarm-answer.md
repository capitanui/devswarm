---
description: Answer an open analyst question for a feature by enqueuing an 'answer' intent into the swarm inbox.
argument-hint: <KEY> <questionId> <answer>
---

# /swarm-answer

> **Dependency:** this command requires the engine CLI to expose an
> `enqueue <intentJson>` subcommand
> (`npx tsx engine/cli.ts enqueue '<json>'`) that writes the given intent to
> `.swarm/inbox/<ts>-<id>.json` via `enqueueIntent`. The builder of
> `engine/cli.ts` (ENGINE) must add this. Until `enqueue` exists, this command
> cannot run — the CLI's `apply-intents` only **drains** the inbox, it does not
> add to it. (The UI server enqueues by POSTing intents; the CLI needs `enqueue`
> for parity.)

Enqueue an answer to one of a feature's open questions. The answer is applied on
the next `/swarm-tick` (`apply-intents`): the matching `question.answer` +
`answeredAt` are set, and once **all** questions are answered the feature leaves
the question stage and goes back to the stage that works the answers in.

## Arguments

`$ARGUMENTS` is: `<KEY> <questionId> <answer...>`

- `<KEY>` — the feature key, e.g. `PROJ-123`.
- `<questionId>` — the `id` of the question (from `/swarm-status` or
  `npx tsx engine/cli.ts feature <KEY>`).
- `<answer...>` — the rest of the line is the free-text answer.

## Steps

1. Parse the first two whitespace-separated tokens as `KEY` and `questionId`;
   everything after is the `answer`. If any are missing, ask the user.
2. (Optional sanity check) confirm the question exists and is unanswered:
   `npx tsx engine/cli.ts feature <KEY>` and look in `questions[]`.
3. Enqueue the intent (mind JSON-escaping of the answer text):
   ```bash
   npx tsx engine/cli.ts enqueue '{"kind":"answer","key":"<KEY>","questionId":"<questionId>","answer":"<answer>"}'
   ```
4. Confirm to the user that the answer is queued and will be applied on the next
   tick. To apply immediately, they can run `/swarm-tick` (or
   `npx tsx engine/cli.ts apply-intents`).
