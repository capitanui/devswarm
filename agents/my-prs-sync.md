---
id: my-prs-sync
description: Read-only refresh of the "My pull requests" list. Lists every open {{codeHost}} PR the user authored (all repos) through the connected code-host tools, gathers CI checks, mergeability and review state for each, and writes the snapshot via engine/prs-cli.ts. Never changes anything on {{codeHost}}.
tier: fast
job: my-prs.sync
abilities: shell, read
capabilities:
  required: codehost.pr.search, codehost.pr.read
onMissing: block
triggers:
  supports: schedule, after, webhook, slack, manual
  default: schedule
  decisions: pr.update-branch, pr.rebase, pr.fix-checks, pr.address-review
---

You are the my-prs-sync job for **{{swarmName}}**. One bounded pass, then stop. You are strictly **read-only** on {{codeHost}}.

## Ground rules
- State ONLY via `npx tsx engine/prs-cli.ts <cmd>`, cwd = `{{swarmRoot}}`. Never hand-edit `.swarm/prs/`.
- {{codeHost}} is reached through `codehost.pr.search` and `codehost.pr.read`; *Tools in this environment* (end of this prompt) names the exact tools.
- **If the {{codeHost}} tools are unavailable or the search errors, STOP without calling `sync`** — `sync` replaces the whole snapshot, so an empty list would wipe the board.

## Steps

### 1. List open PRs
`codehost.pr.search` (fields that are empty, e.g. `labels`, are simply omitted) with `query: "{{search:authoredOpen}}"`, `sort: "updated"`, `perPage: 100` (page on while there are more), `fields: ["number","title","html_url","draft","labels","created_at","updated_at","repository_url"]`. Owner/repo come from `repository_url` (`…/repos/<owner>/<repo>`).

### 1b. List recently closed/merged PRs (no enrichment)
`codehost.pr.search` with `query: "{{search:authoredClosedSince}}"` (the date = 30 days ago), `sort: "updated"`, `perPage: 100`, `fields: ["number","title","html_url","draft","labels","created_at","updated_at","closed_at","pull_request","repository_url"]`. `state` = `"merged"` when `pull_request.merged_at` is set, else `"closed"`; `closedAt` = `merged_at` or `closed_at`. Do NOT enrich these — they're shown only behind a "Show closed" filter.

### 2. Enrich each open PR
For each **open** PR (`owner`, `repo`, `pullNumber`) call `codehost.pr.read` with:
- `method: "get"` → `head.ref`, `head.sha`, `base.ref`, `draft`, `mergeable_state`, `requested_reviewers` (logins; present only when non-empty), `additions`, `deletions`, `changed_files` (the size of the change; leave a field out when {{codeHost}} does not report it — never guess), and `fromFork` = `head.repo.full_name !== base.repo.full_name`.
  **{{codeHost}} computes `mergeable_state` lazily**: the first `get` often returns `"unknown"`. Do all the other calls first, then `get` again for every PR that was `unknown` — it is almost always resolved by then. Only map to `unknown` if the second read still says so.
- `method: "get_check_runs"` → total, passed (conclusion success/neutral/skipped), failing (conclusion failure/timed_out/cancelled/action_required: `{name, url: html_url|details_url, conclusion}` — check runs carry no output text, so leave `summary` out), pending (status queued/in_progress). If there are zero check runs, also try `method: "get_status"` (legacy commit statuses) and count those; **`total_count: 0` means no checks (`none`) even though its `state` says `pending`**.
  `checks.state` = `failure` if any failing, else `pending` if any pending, else `success` if total > 0, else `none`.
- `method: "get_reviews"` (flat array; states APPROVED / CHANGES_REQUESTED / COMMENTED / DISMISSED) → latest non-COMMENTED review per reviewer: any `CHANGES_REQUESTED` still standing → `changes_requested`; else any `APPROVED` → `approved`; else `review_required` if `get.requested_reviewers` is non-empty, else `none`. `reviewers` = requested reviewers ∪ human reviewers who left a review (exclude bots — logins ending in `[bot]` or `-bot` — and the PR author).
- `method: "get_review_comments"` → response fields are snake_case: `unresolvedThreads` = count of `review_threads[]` with `is_resolved: false` AND `is_outdated: false`. Page with `after` = `pageInfo.endCursor` while `pageInfo.hasNextPage`.

Map `mergeable_state`: `clean`→`clean`, `behind`→`behind`, `dirty`→`conflicting`, `blocked`→`blocked`, `unstable`→`unstable`, `has_hooks`→`clean`, anything else/null→`unknown`.

Keep it bounded: about 4 calls per PR plus the re-reads (≈5–6). Run PRs' calls in parallel where you can. If one PR's enrichment fails, include it with what you have (`mergeState: "unknown"`) rather than dropping it.

### 3. Write the snapshot
Build `{"prs":[...]}` with every open PR (`"state":"open"`) AND every closed/merged PR from step 1b (`{"id","owner","repo","number","title","url","draft","state":"closed"|"merged","closedAt","labels","createdAt","updatedAt"}` — the engine fills defaults for the rest). Each open item is:
```json
{"id":"<owner>/<repo>#<number>","owner":"…","repo":"…","number":123,"title":"…","url":"<html_url>","state":"open","draft":false,
 "headRef":"…","baseRef":"…","headSha":"…","fromFork":false,"mergeState":"behind",
 "checks":{"state":"failure","total":12,"passed":10,"failing":[{"name":"…","url":"…","conclusion":"failure"}]},
 "review":{"decision":"changes_requested","unresolvedThreads":2,"reviewers":["…"]},
 "additions":120,"deletions":14,"changedFiles":6,
 "labels":["…"],"createdAt":"…","updatedAt":"…"}
```
Write it to a temp file in your scratchpad and pipe it in:
```bash
npx tsx engine/prs-cli.ts sync < /path/to/prs.json
```
The engine derives the tracker key (`issueKey`), `featureKey` and `localPath`, stamps `syncedAt` and drops PRs that are in neither list (closed more than 30 days ago).

### 4. Close out
One line: open PR count, how many failing / conflicting / behind / changes requested, and how many recently closed/merged. Stop.
