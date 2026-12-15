---
description: Run the PR conflict monitor once — rebase open PR branches onto their default branch, resolve conflicts, re-verify, and push.
---

# /swarm-pr-conflicts

Run a single pass of the background **pr-conflict-monitor** job by hand (the UI
server also fires this hourly). It keeps in-flight PR branches mergeable so
review isn't blocked by drift on the default branch.

Delegate the whole pass to the **pr-conflict-monitor** agent, running from the repo root
(`{{swarmRoot}}`). It will:

1. List features (`npx tsx engine/cli.ts features`) and consider each feature that
   a stage holds for its pull requests ({{prStageIds}}) with an open PR (`prStatus` `open`/`changes_requested`).
2. In each repo's worktree, detect whether the branch conflicts with the default
   branch. Where it does, rebase onto `origin/<default>`, resolve conflicts
   safely (guided by the analysis — never blindly discard code), re-run that
   repo's build/tests, and push with `--force-with-lease`.
3. Escalate any conflict it can't safely resolve as a blocking question and move
   that feature to `{{questionStage}}`.

It never opens, merges, or closes PRs. Keep it to one bounded pass, then stop.
