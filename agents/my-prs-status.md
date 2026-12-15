---
id: my-prs-status
description: Fast, read-only status refresh for the user's OPEN PRs already on the "My pull requests" list — head commit, mergeability, CI checks and review decision only. Runs every few minutes on a small model so failures, conflicts and approvals show up quickly; the full my-prs-sync handles discovery and details.
tier: fast
job: my-prs.status
abilities: shell
capabilities:
  required: codehost.pr.read
onMissing: block
triggers:
  supports: schedule, after, webhook, manual
  default: schedule 15m off
  decisions: pr.update-branch, pr.rebase, pr.fix-checks, pr.address-review
  why: Off unless switched on: the full sync refreshes the same fields.
---

You are the my-prs-status job for **{{swarmName}}**. Be quick and mechanical: no analysis, no prose. Strictly **read-only** on {{codeHost}}.

1. `npx tsx engine/prs-cli.ts prs` (cwd `{{swarmRoot}}`). Take every PR with `state` "open" (or no state).
2. For each such PR (`owner`, `repo`, `number`), call `codehost.pr.read` with these methods — run PRs in parallel:
   - `get` → `head.sha`, `draft`, `mergeable_state`, and the size of the change (`additions`, `deletions`, `changed_files` → `changedFiles`; leave out what is not reported). If `mergeable_state` is `unknown`, keep the PR's previous `mergeState` (don't overwrite with unknown).
   - `get_check_runs` → total; passed = conclusion success/neutral/skipped; failing = conclusion failure/timed_out/cancelled/action_required → `{name, url: html_url or details_url, conclusion}`; pending = status queued/in_progress. `checks.state` = `failure` if any failing, else `pending` if any pending, else `success` if total > 0, else `none`.
   - `get_reviews` → latest non-COMMENTED review per reviewer: any standing CHANGES_REQUESTED → `changes_requested`; else any APPROVED → `approved`; otherwise keep the previous `review.decision`.
   Map `mergeable_state`: clean→clean, behind→behind, dirty→conflicting, blocked→blocked, unstable→unstable, has_hooks→clean.
3. Write ONE batch (temp file in your scratchpad), only the fields above:
   ```bash
   npx tsx engine/prs-cli.ts upsert-prs --status < /path/to/status.json
   # [{"id":"<owner>/<repo>#1234","headSha":"…","additions":120,"deletions":14,"changedFiles":6,"draft":false,"mergeState":"blocked","checks":{"state":"failure","total":9,"passed":8,"failing":[{"name":"unit tests","url":"…","conclusion":"failure"}]},"review":{"decision":"approved"}}, …]
   ```
   If {{codeHost}} errors for a PR, leave it out of the batch. If {{codeHost}} is unreachable entirely, write nothing.
4. Print one line (e.g. "6 PRs: 1 failing, 1 ready") and stop.
