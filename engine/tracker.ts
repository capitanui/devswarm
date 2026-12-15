/**
 * The tracker, as the engine sees it: provider-neutral.
 *
 * The engine never calls a tracker. Agents do, through whatever connector
 * provides the `tracker.*` capabilities, and hand the engine issues in ONE
 * shape — `TrackerIssue` below — whichever provider they came from. How a
 * provider's own fields map onto it (which field is the key, what a status
 * type is called, how priorities are numbered) is written in that
 * connector's usage notes (`connectors.<id>.notes["tracker.issue.list"]`,
 * seeded from the preset) and so reaches the agent's prompt; it is not in
 * engine code.
 *
 * In the other direction the engine queues write-backs (`TrackerSync`): a
 * status to reach, or a transition to perform (trackers whose workflow is
 * transition-based), and optionally "assign to me".
 */
import { STATUS_CATEGORIES, statusCategoryOf, type StatusCategory, type SwarmConfig } from "./config.js";
import { migrateIssueFields } from "./migrations/state.js";

/**
 * The normalised issue handed to `engine/cli.ts reconcile` (and, without
 * `source`, to `link-issue`). Only `key` and `title` are required.
 */
export interface TrackerIssue {
  /** The key people use, matching `tracker.keyPattern`, e.g. "PROJ-123". */
  key: string;
  /** The tracker's internal, stable id of the issue (survives a key change). */
  id?: string;
  /** Address of the issue page. */
  url?: string;
  title: string;
  /** Team (or project) the issue lives in. */
  team?: string;
  /** Narrower grouping inside the team, when the tracker has one. */
  project?: string;
  /** Current status name, as the tracker shows it. */
  status?: string;
  /**
   * Neutral category of that status: triage | backlog | unstarted | started |
   * completed | canceled. A provider's own status type is accepted too and
   * mapped through `tracker.statusCategories`.
   */
  statusCategory?: string;
  /** 0 = none, 1 = urgent, 2 = high, 3 = medium, 4 = low. */
  priority?: number;
  /** The issue's size estimate (points), when the tracker has one. */
  estimate?: number;
  labels?: string[];
  /** Key of the parent issue (an epic), if any. */
  parent?: string;
  /** Branch name the tracker suggests for the issue, if it suggests one. */
  branch?: string;
  /** Display name of the assignee; absent = unassigned. */
  assignee?: string;
  /** ISO timestamps of the issue itself. */
  createdAt?: string;
  updatedAt?: string;
  /** Why discovery reports it: assigned to the user, in the team backlog, or fetched by key. */
  source?: "assigned" | "team-pool" | "manual";
}

/** The fields of a feature record that mirror the tracker issue. */
export interface IssueFields {
  key: string;
  title: string;
  issueId?: string;
  issueUrl?: string;
  team?: string;
  project?: string;
  trackerStatus?: string;
  trackerStatusCategory?: StatusCategory;
  priority?: number;
  estimate?: number;
  labels?: string[];
  parentKey?: string;
  gitBranchName?: string;
  assignee?: string;
  issueCreatedAt?: string;
  issueUpdatedAt?: string;
  source?: "assigned" | "team-pool" | "manual";
}

/** Neutral name → the feature-record field it is stored in. */
const FIELD_OF: Record<string, keyof IssueFields> = {
  id: "issueId",
  url: "issueUrl",
  status: "trackerStatus",
  statusCategory: "trackerStatusCategory",
  parent: "parentKey",
  branch: "gitBranchName",
  createdAt: "issueCreatedAt",
  updatedAt: "issueUpdatedAt",
};

const RECORD_FIELDS: Array<keyof IssueFields> = [
  "key",
  "title",
  "issueId",
  "issueUrl",
  "team",
  "project",
  "trackerStatus",
  "trackerStatusCategory",
  "priority",
  "estimate",
  "labels",
  "parentKey",
  "gitBranchName",
  "assignee",
  "issueCreatedAt",
  "issueUpdatedAt",
  "source",
];

/**
 * A normalised issue as feature-record fields. Accepts the neutral names
 * (`TrackerIssue`) and, for agents and scripts written earlier, the record's
 * own field names (`issueUrl`, `trackerStatus`, …). The status category is
 * resolved against the config; one that cannot be resolved is dropped rather
 * than stored as an unknown value. Unknown fields are ignored.
 */
export function issueToFields(cfg: Pick<SwarmConfig, "tracker">, raw: Record<string, unknown>): IssueFields {
  const src: Record<string, unknown> = migrateIssueFields({ ...raw });
  const out: Record<string, unknown> = {};
  for (const [neutral, field] of Object.entries(FIELD_OF)) if (src[neutral] !== undefined && src[neutral] !== null) out[field] = src[neutral];
  for (const field of RECORD_FIELDS) if (src[field] !== undefined && src[field] !== null) out[field] = src[field];
  // A priority given as {value, name} (some servers) → its number.
  const pr = out.priority as unknown;
  if (pr && typeof pr === "object" && typeof (pr as any).value === "number") out.priority = (pr as any).value;
  // An estimate that is not a number (a t-shirt size, a text) is not kept: a size limit then reads "unknown" rather than a guess.
  if (out.estimate !== undefined && !(typeof out.estimate === "number" && Number.isFinite(out.estimate) && out.estimate >= 0)) delete out.estimate;
  const cat = statusCategoryOf(cfg, typeof out.trackerStatusCategory === "string" ? out.trackerStatusCategory : undefined, typeof out.trackerStatus === "string" ? out.trackerStatus : undefined);
  if (cat) out.trackerStatusCategory = cat;
  else delete out.trackerStatusCategory;
  return out as unknown as IssueFields;
}

/** Whether a category means the issue is closed on the tracker. */
export function isClosedCategory(category: string | undefined): boolean {
  return category === "completed" || category === "canceled";
}

export { STATUS_CATEGORIES, type StatusCategory };
