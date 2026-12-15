/**
 * Versioned migration of stored state (`.swarm/**`): feature records, inbox
 * intents, on-demand runs, test reports and the PR snapshots.
 *
 * State version 1 (records with no `schema` field) named one tracker in its
 * fields. Version 2 is provider-neutral:
 *
 *   feature.trackerStatusType            → feature.trackerStatusCategory
 *   feature.linearCreate                 → feature.trackerCreate
 *   linkedPrs[].matchedBy "linear-attachment" → "tracker-attachment"
 *   intent kind "create-linear"          → "create-issue"
 *   PR / review-request `linearKey`      → `issueKey`
 *
 * Every reader applies these on load, so a record written by either version
 * loads; every writer writes version 2. The functions are pure, idempotent
 * and tolerate anything (unknown input is returned as it is).
 *
 * The old names appear only here. No imports from the rest of the engine.
 */

export const STATE_VERSION = 2;

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Version-1 status type → neutral category. */
const V1_STATUS_TYPE: Record<string, string> = { duplicate: "canceled" };

function rename(o: Record<string, any>, from: string, to: string, map: (v: any) => any = (v) => v): void {
  if (!(from in o)) return;
  if (o[to] === undefined && o[from] !== undefined) o[to] = map(o[from]);
  delete o[from];
}

/** An on-demand run record (`.swarm/ondemand/RUN-<n>.json`). */
export function migrateOnDemandRun<T>(run: T): T {
  if (!isObject(run)) return run;
  (run as Record<string, any>).schema = STATE_VERSION;
  return run;
}

/** A feature record (`.swarm/features/<KEY>.json`). */
export function migrateFeatureRecord<T>(feature: T): T {
  if (!isObject(feature)) return feature;
  const f: Record<string, any> = feature;
  rename(f, "trackerStatusType", "trackerStatusCategory", (v) => (typeof v === "string" ? V1_STATUS_TYPE[v] ?? v : v));
  rename(f, "linearCreate", "trackerCreate");
  if (Array.isArray(f.linkedPrs)) {
    for (const pr of f.linkedPrs) if (isObject(pr) && pr.matchedBy === "linear-attachment") pr.matchedBy = "tracker-attachment";
  }
  f.schema = STATE_VERSION;
  return feature;
}

/** The fields of an issue as an agent hands them to the engine (`reconcile`, `link-issue`, `patch`): old names accepted. */
export function migrateIssueFields<T>(issue: T): T {
  if (!isObject(issue)) return issue;
  rename(issue, "trackerStatusType", "trackerStatusCategory", (v) => (typeof v === "string" ? V1_STATUS_TYPE[v] ?? v : v));
  rename(issue, "linearCreate", "trackerCreate");
  return issue;
}

/** Intent kinds that were renamed. */
const INTENT_KINDS: Record<string, string> = { "create-linear": "create-issue" };

/** An inbox intent (`.swarm/inbox/*.json`, POST /api/intents). */
export function migrateIntent<T>(intent: T): T {
  if (!isObject(intent)) return intent;
  const i: Record<string, any> = intent;
  if (typeof i.kind === "string" && INTENT_KINDS[i.kind]) i.kind = INTENT_KINDS[i.kind];
  return intent;
}

/** One pull request of the pull-request list's or the review requests' snapshot. */
export function migratePrRecord<T>(pr: T): T {
  if (!isObject(pr)) return pr;
  rename(pr, "linearKey", "issueKey");
  return pr;
}

/** CLI commands that were renamed: the old name still works. */
export const LEGACY_CLI_COMMANDS: Record<string, string> = {
  "linear-creates": "issue-creates",
  "claim-linear-create": "claim-issue-create",
  "link-linear": "link-issue",
  "fail-linear-create": "fail-issue-create",
};
