---
description: Refresh the "My pull requests" list — list every open {{codeHost}} PR you authored with CI, mergeability and review state (read-only). Pass an action to have pr-doctor work a PR, e.g. "/swarm-prs rebase <owner>/<repo>#1234".
---

# /swarm-prs

From the repo root (`{{swarmRoot}}`):

- **No arguments** — run one pass of the **my-prs-sync** agent. It is read-only on {{codeHost}} and writes the
  snapshot with `npx tsx engine/prs-cli.ts sync`. Then print a short table:
  PR, CI, merge state, review.
- **`<kind> <owner/repo#number> [instruction…]`** where kind is one of
  `update-branch | rebase | fix-checks | address-review | close | instruct` — queue it
  with `npx tsx engine/prs-cli.ts request <PR_ID> <kind> --instruction "<text>"`
  (the PR must be in the snapshot; sync first if not), then run the
  **pr-doctor** agent for the returned action id
  and report its recorded result.

Arguments: $ARGUMENTS
