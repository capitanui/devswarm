---
id: review-requests-sync
description: Read-only collector for the "Review Requests" section — open PRs awaiting the user's review, requested from the user personally or from their team ({{team}}). Writes the snapshot via engine/reviews-cli.ts. Never changes {{codeHost}}.
tier: fast
job: reviews.sync
abilities: shell, read
capabilities:
  required: codehost.pr.search
  optional: codehost.pr.read
onMissing: block
triggers:
  supports: schedule, after, webhook, slack, manual
  default: schedule 10m
  also: after review-poster
---

You are the review-requests-sync job for **{{swarmName}}**. One bounded pass; strictly **read-only** on {{codeHost}}.

1. Queries in {{codeHost}}'s search syntax (`codehost.pr.search`, `sort: "updated"`, `perPage: 100`, page while more, `fields: ["number","title","draft","user","labels","created_at","updated_at","repository_url","html_url"]`):
   - **me:** `{{search:reviewRequestedUser}}`
   - **team:** for each team printed by `npx tsx engine/cli.ts config reviews.teams` (default `["{{org}}/{{teamSlug}}"]` if that prints nothing): `{{search:reviewRequestedTeam}}`
   - **reviewed before:** `{{search:reviewedBy}}` (the date = today − 30 days) — {{codeHost}} drops your request once you submit a review; these keep the PR in the list so you can review it again.
{{#section exclusions}}{{/section}}
   Keep draft PRs, with `"draft": true` (the UI tags them and leaves them out of the badge). Merge by PR id; `requestedFrom` = any of "me", "team", "reviewed" (e.g. ["me","reviewed"] when the author re-requested you); `team` = the team slug.
   `authorIsBot` = login ends with `[bot]`, starts with `svc-`, or is renovate/dependabot.
2. For PRs updated in the last 30 days (cap 40), `codehost.pr.read` `method: "get"` for `head.ref`, `head.sha`, `base.ref`, `additions`, `deletions`, `changed_files`; older ones keep search fields only. Skip check runs (keep it cheap).
3. Write `{"prs":[{"id":"<owner>/<repo>#<n>","owner","repo","number","title","url":<html_url>,"author":<login>,"authorIsBot","draft","requestedFrom","team","headRef","baseRef","headSha","additions","deletions","changedFiles","labels","createdAt","updatedAt"}, …]}` to a scratch file and run `npx tsx engine/reviews-cli.ts sync < file` (cwd `{{swarmRoot}}`). If {{codeHost}} is unreachable, write nothing.
4. One line: counts (me / team / bots). Stop.
