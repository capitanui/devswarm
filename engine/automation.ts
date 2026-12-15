/**
 * Automation — what starts an agent or a job, and which decisions are made
 * without a person. One model, as data.
 *
 *   Trigger        how a run is started: by a person (`manual`), by the
 *                  lifecycle tick for an item in its stage (`stage`), on a
 *                  `schedule`, `after` another job or agent finished, on an
 *                  engine `event`, by a `webhook`, or by a `slack` message.
 *   Decision       a point where a person decides today (post a review draft,
 *                  approve a gate, sign off, claim a backlog issue, act on a
 *                  pull request) and a policy may decide instead.
 *   Rule           config `automation.rules.<id>`: what is in effect for one
 *                  startable (`target` + `trigger`) or one decision point
 *                  (`target` + `policy`), with its guards.
 *
 * Every agent declares the trigger kinds it supports and its default in its
 * frontmatter (`triggers:`); every job that is not an agent, and every
 * decision point, is declared here (the core's) or by its module
 * (engine/modules.ts `jobs`, `decisions`). Those declarations are the
 * catalog (`buildCatalog`). The config says what is in effect: its rules are
 * laid over the declared defaults (`effectiveRules`).
 *
 * Everything in this file is pure: values in, values out. The runtime that
 * arms timers, starts runs and records what it did is ui/server/automation.ts.
 *
 * Node built-ins only; type imports from the rest of the engine. No value
 * import from ./config.ts (which imports this file for its schema and defaults).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import type { ConfigSpec } from "./config.js";
import type { ModuleDefinition } from "./modules.js";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const TRIGGER_KINDS = ["manual", "stage", "schedule", "after", "event", "webhook", "slack"] as const;
export type TriggerKind = (typeof TRIGGER_KINDS)[number];

export const TRIGGER_KIND_TEXT: Record<TriggerKind, string> = {
  manual: "A person starts it",
  stage: "The lifecycle tick starts it for an item in its stage",
  schedule: "On a schedule",
  after: "After another job or agent finished",
  event: "On an event",
  webhook: "A webhook call",
  slack: "A Slack message",
};

/** The engine events a rule can listen to. */
export const EVENTS = {
  "item.stage": "A work item entered a stage",
  "review.requested": "A new review request was found",
  "pr.checks_failed": "A pull request's checks failed",
  "pr.conflicts": "A pull request got conflicts",
  "pr.changes_requested": "Changes were requested on a pull request",
  "pr.approved": "A pull request was approved",
  "pr.merged": "A pull request was merged",
  "backlog.candidate": "A new backlog candidate was found",
  "question.answered": "A question was answered",
  "gate.decided": "A gate was decided",
  "run.failed": "A run failed",
  "run.interrupted": "A run was interrupted",
  "tracker.write_back_queued": "A tracker status write-back was queued",
  "issue.create_requested": "A local task asked for its tracker issue",
} as const;
export type EventName = keyof typeof EVENTS;
export const EVENT_NAMES = Object.keys(EVENTS) as EventName[];

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Day = (typeof DAYS)[number];
export const WEEKDAYS: Day[] = ["mon", "tue", "wed", "thu", "fri"];
export const ALL_DAYS: Day[] = [...DAYS];

/** What an automatic start or decision is about. */
export type ItemKind = "work-item" | "pull-request" | "review-request" | "none";

export interface ItemRef {
  kind: ItemKind;
  /** The work item's key, or the pull request's id ("owner/repo#n"). */
  key?: string;
  /** What filters and policies read: repo, author, labels, statusCategory, requestedFrom, changedLines, stage, version, … */
  facts?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Config shapes (config `automation`)
// ---------------------------------------------------------------------------

export interface HoursWindow {
  /** "HH:MM", 24-hour. */
  from: string;
  to: string;
  /** IANA time zone; unset = the schedule's, else the machine's. */
  timezone?: string;
}

export interface ScheduleSpec {
  /** Cadence, e.g. "15m", "1h". Unset = the shared cadence (`automation.schedule.every`). */
  every?: string;
  /** Days it runs on. Unset = the shared days. */
  days?: Day[];
  /** Hours it runs in. Unset = all day. */
  hours?: HoursWindow;
  /** IANA time zone the days and hours are read in. Unset = the shared one, else the machine's. */
  timezone?: string;
}

export interface Filter {
  /** Repositories ("owner/repo") or project names. */
  repos?: string[];
  authors?: string[];
  /** Any of these labels. */
  labels?: string[];
  /** Tracker status categories. */
  statusCategories?: string[];
  /** Review requests: asked of me, of my team. */
  requestedFrom?: Array<"me" | "team">;
  /** At most this many changed lines (additions + deletions). */
  maxChangedLines?: number;
  maxChangedFiles?: number;
  /** `item.stage`: only these stages. */
  stages?: string[];
}

export type Trigger =
  | { kind: "manual" }
  | { kind: "stage" }
  | ({ kind: "schedule" } & ScheduleSpec)
  | { kind: "after"; of: string[]; items?: "new" | "changed" | "all" }
  | { kind: "event"; event: EventName; filter?: Filter }
  | { kind: "webhook"; hook: string }
  | { kind: "slack"; pattern?: string; command?: string; channel?: string };

export interface Guards {
  maxPerHour?: number;
  maxPerDay?: number;
  /** What the runs this rule started may cost in one day (USD). */
  dailyBudgetUsd?: number;
  /** Nothing is started while a run started under the same key is going. */
  singleFlight?: string;
  quietHours?: HoursWindow;
}

/** The conditions and settings of a decision. Which fields a decision point reads is in its declaration (`fields`). */
export interface Policy {
  // review.post
  /** What is posted when the conditions hold: an approval alone, or an approval with the draft's minor comments. */
  post?: "approve" | "approve-with-comments";
  /** Severities that leave the draft for the person (default blocker, major). */
  blockingSeverities?: string[];
  /** Post a "request changes" review when the draft's verdict is that. Off unless set. */
  allowRequestChanges?: boolean;
  /** The reviewer's verdicts that are posted as an approval (default: approve alone — a draft whose verdict is "comment" is left for the person). */
  verdicts?: Array<"approve" | "comment">;
  // filters shared by the decisions about pull requests and backlog issues
  authors?: string[];
  repos?: string[];
  maxChangedLines?: number;
  requestedFrom?: Array<"me" | "team">;
  labels?: string[];
  excludeLabels?: string[];
  // gates
  noOpenQuestions?: boolean;
  maxRisk?: "low" | "medium" | "high";
  maxSize?: "S" | "M" | "L" | "XL";
  maxRepos?: number;
  // backlog.claim
  maxInProgress?: number;
  /** Lowest urgency taken: 1 = urgent only … 4 = down to low. */
  maxPriority?: number;
  /** The largest size taken: the issue's estimate on the tracker (points). An issue without one is not taken. */
  maxEstimate?: number;
  teams?: string[];
  // pull-request actions
  minMinutesBetween?: number;
  /** Settings of a pack's decision point. */
  params?: Record<string, string>;
}

export interface Rule {
  enabled: boolean;
  /** A startable (an agent or job id, or `stage:<id>`), or a decision point. */
  target: string;
  trigger?: Trigger;
  policy?: Policy;
  guards?: Guards;
  /** Record what it would have started or decided, without doing it. */
  dryRun?: boolean;
  /** Ask first: raise an Inbox item instead of starting or deciding; the person does it from there, or dismisses it. */
  ask?: boolean;
  /**
   * This rule may act outside the swarm (post, approve, write, push) without a person. Never read from a config
   * file: the loader sets it when the person confirmed this rule on this machine (`automation.consent`, kept in
   * the local file) and the rule still is what they confirmed, or when it is a default that was automatic before.
   */
  outward?: boolean;
}

export interface Hook {
  /** `${secret:NAME}` — never the value. */
  secret: string;
  /** hmac: `X-Swarm-Signature: sha256=<hex of HMAC-SHA256(secret, "<timestamp>.<body>")>`; bearer: `Authorization: Bearer <secret>`. */
  auth: "hmac" | "bearer";
  /** Dotted paths into the JSON body. */
  map?: { key?: string; repo?: string; pr?: string };
}

export interface AutomationConfig {
  /** Stops every automatic start and decision. */
  paused: boolean;
  /** The shared cadence, days and time zone of the schedule triggers that set none. */
  schedule: { every: string; days: Day[]; timezone?: string };
  /** How long an automatic action is listed in the Inbox under "Done automatically". */
  keepDone: string;
  /** A rule that fails this many times in a row pauses itself. */
  failuresToPause: number;
  rules: Record<string, Partial<Rule>>;
  hooks: Record<string, Hook>;
  /**
   * What the person confirmed on this machine: rule id → the fingerprint (`ruleConsent`) of the rule as they
   * confirmed it. Read from the local config file only; a rule that was changed since — by an import, by a
   * profile pulled from a repository — is not covered by it.
   */
  consent?: Record<string, string>;
}

export const RULE_ID_RE = /^[a-z][A-Za-z0-9_.:-]{0,79}$/;
export const HOOK_ID_RE = /^[a-z][a-z0-9-]{0,39}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The rules a fresh install has: what was automatic before automation was a model. They equal the declared defaults of the core's definitions (tests/automation.test.ts holds them together). */
export const DEFAULT_RULES: Record<string, Rule> = {
  tick: { enabled: true, target: "tick", trigger: { kind: "schedule", every: "15m", days: ALL_DAYS } },
  "tracker-discovery": { enabled: true, target: "tracker-discovery", trigger: { kind: "after", of: ["tick"] } },
  "pr-sync": { enabled: true, target: "pr-sync", trigger: { kind: "schedule" } },
  "pr-conflict-monitor": { enabled: true, target: "pr-conflict-monitor", trigger: { kind: "schedule" } },
  "tracker-sync": { enabled: true, target: "tracker-sync", trigger: { kind: "event", event: "tracker.write_back_queued" } },
  "task-tracker-creator": { enabled: true, target: "task-tracker-creator", trigger: { kind: "event", event: "issue.create_requested" } },
  recovery: { enabled: true, target: "recovery", trigger: { kind: "event", event: "run.interrupted" } },
  "pool-pr-check": { enabled: true, target: "pool-pr-check", trigger: { kind: "after", of: ["tracker-discovery"] } },
  "my-prs-sync": { enabled: true, target: "my-prs-sync", trigger: { kind: "schedule" } },
  "my-prs-status": { enabled: false, target: "my-prs-status", trigger: { kind: "schedule", every: "15m" } },
  "review-requests-sync": { enabled: true, target: "review-requests-sync", trigger: { kind: "schedule", every: "10m" } },
  "review-requests-sync:after-review-poster": { enabled: true, target: "review-requests-sync", trigger: { kind: "after", of: ["review-poster"] } },
  "pr.update-branch": { enabled: true, target: "pr.update-branch", outward: true, policy: {} },
};

export const DEFAULT_AUTOMATION: AutomationConfig = {
  paused: false,
  schedule: { every: "1h", days: WEEKDAYS },
  keepDone: "24h",
  failuresToPause: 3,
  rules: DEFAULT_RULES,
  hooks: {},
};

// --- schema (engine/config.ts puts it at `automation`) ---

const str: ConfigSpec = { t: "string" };
const bool: ConfigSpec = { t: "boolean" };
const strings: ConfigSpec = { t: "array", of: str };
const count: ConfigSpec = { t: "number", int: true, min: 0 };
const hhmm: ConfigSpec = { t: "string", pattern: HHMM_RE, expect: 'a time of day as "HH:MM"' };
const days: ConfigSpec = { t: "array", of: { t: "string", enum: DAYS } };
const HOURS: ConfigSpec = { t: "object", fields: { from: hhmm, to: hhmm, timezone: str }, required: ["from", "to"] };
const FILTER: ConfigSpec = {
  t: "object",
  fields: {
    repos: strings,
    authors: strings,
    labels: strings,
    statusCategories: strings,
    requestedFrom: { t: "array", of: { t: "string", enum: ["me", "team"] } },
    maxChangedLines: count,
    maxChangedFiles: count,
    stages: strings,
  },
};
const TRIGGER: ConfigSpec = {
  t: "object",
  fields: {
    kind: { t: "string", enum: TRIGGER_KINDS },
    every: { t: "duration", timer: true },
    days,
    hours: HOURS,
    timezone: str,
    of: strings,
    items: { t: "string", enum: ["new", "changed", "all"] },
    event: { t: "string", enum: EVENT_NAMES },
    filter: FILTER,
    hook: { t: "string", pattern: HOOK_ID_RE, expect: "the id of a webhook" },
    pattern: { t: "regex" },
    command: str,
    channel: str,
  },
};
const GUARDS: ConfigSpec = {
  t: "object",
  fields: { maxPerHour: count, maxPerDay: count, dailyBudgetUsd: { t: "number", min: 0 }, singleFlight: str, quietHours: HOURS },
};
const POLICY: ConfigSpec = {
  t: "object",
  fields: {
    post: { t: "string", enum: ["approve", "approve-with-comments"] },
    blockingSeverities: { t: "array", of: { t: "string", enum: ["blocker", "major", "minor", "nit"] } },
    allowRequestChanges: bool,
    verdicts: { t: "array", of: { t: "string", enum: ["approve", "comment"] } },
    authors: strings,
    repos: strings,
    maxChangedLines: count,
    requestedFrom: { t: "array", of: { t: "string", enum: ["me", "team"] } },
    labels: strings,
    excludeLabels: strings,
    noOpenQuestions: bool,
    maxRisk: { t: "string", enum: ["low", "medium", "high"] },
    maxSize: { t: "string", enum: ["S", "M", "L", "XL"] },
    maxRepos: count,
    maxInProgress: count,
    maxPriority: { t: "number", int: true, min: 1, max: 4 },
    maxEstimate: { t: "number", min: 0 },
    teams: strings,
    minMinutesBetween: count,
    params: { t: "map", of: str },
  },
};
const RULE: ConfigSpec = {
  t: "object",
  fields: { enabled: bool, target: str, trigger: TRIGGER, policy: POLICY, guards: GUARDS, dryRun: bool, ask: bool, outward: bool },
};
const HOOK: ConfigSpec = {
  t: "object",
  fields: { secret: { t: "secretTemplate" }, auth: { t: "string", enum: ["hmac", "bearer"] }, map: { t: "object", fields: { key: str, repo: str, pr: str } } },
  required: ["secret", "auth"],
};

export const AUTOMATION_SCHEMA: ConfigSpec = {
  t: "object",
  fields: {
    paused: bool,
    schedule: { t: "object", fields: { every: { t: "duration", timer: true }, days, timezone: str }, required: ["every", "days"] },
    keepDone: { t: "duration" },
    failuresToPause: { t: "number", int: true, min: 1 },
    rules: { t: "map", key: RULE_ID_RE, keyExpect: 'a rule id: a lowercase letter, then letters, digits and . _ : -', of: RULE },
    hooks: { t: "map", key: HOOK_ID_RE, keyExpect: 'a webhook id of lowercase letters, digits and "-"', of: HOOK },
    consent: { t: "map", of: str },
  },
  required: ["paused", "schedule", "keepDone", "failuresToPause", "rules", "hooks"],
};

// ---------------------------------------------------------------------------
// Durations and clocks
// ---------------------------------------------------------------------------

/** "15m", "1h", "30s", "2d" or plain ms; NaN when it is none of these. (The config's own parser is in ./config.ts, which this file cannot import.) */
export function durationMs(s: unknown): number {
  if (typeof s === "number") return Number.isFinite(s) ? s : NaN;
  if (typeof s !== "string") return NaN;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/.exec(s);
  if (!m) return NaN;
  return Number(m[1]) * ({ ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] ?? "ms"] ?? 1);
}

export function durationWords(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "never";
  const unit = (n: number, one: string) => `${Number.isInteger(n) ? n : n.toFixed(1)} ${one}${n === 1 ? "" : "s"}`;
  if (ms % 864e5 === 0) return unit(ms / 864e5, "day");
  if (ms % 36e5 === 0) return unit(ms / 36e5, "hour");
  if (ms >= 6e4) return unit(Math.round(ms / 6e4), "minute");
  return unit(Math.round(ms / 1e3), "second");
}

export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || !tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The day of the week and the minute of the day of `now` in a time zone (the machine's when none is given). */
export function clockIn(now: Date, timezone?: string): { day: Day; minutes: number } {
  if (!timezone || !isTimeZone(timezone)) return { day: DAYS[(now.getDay() + 6) % 7], minutes: now.getHours() * 60 + now.getMinutes() };
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = (get("weekday").toLowerCase().slice(0, 3) as Day) || "mon";
  return { day: DAYS.includes(day) ? day : "mon", minutes: (Number(get("hour")) % 24) * 60 + Number(get("minute")) };
}

const minutesOf = (hhmmText: string): number => Number(hhmmText.slice(0, 2)) * 60 + Number(hhmmText.slice(3, 5));

/** Whether a minute of the day is inside a window; a window whose end is before its start runs over midnight. */
export function inHours(w: HoursWindow, minutes: number): boolean {
  const from = minutesOf(w.from);
  const to = minutesOf(w.to);
  if (from === to) return true;
  return from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
}

/** A schedule trigger with what it leaves unset taken from the shared schedule. */
export function resolvedSchedule(t: ScheduleSpec, shared: AutomationConfig["schedule"]): { everyMs: number; days: Day[]; hours?: HoursWindow; timezone?: string } {
  const everyMs = durationMs(t.every ?? shared.every);
  return { everyMs, days: t.days ?? shared.days, ...(t.hours ? { hours: t.hours } : {}), ...((t.timezone ?? t.hours?.timezone ?? shared.timezone) ? { timezone: t.timezone ?? t.hours?.timezone ?? shared.timezone } : {}) };
}

/** Whether a schedule may fire now: its day, and its hours when it has any. */
export function scheduleOpen(t: ScheduleSpec, shared: AutomationConfig["schedule"], now: Date): { open: boolean; reason?: string } {
  const s = resolvedSchedule(t, shared);
  const clock = clockIn(now, s.timezone);
  if (!s.days.includes(clock.day)) return { open: false, reason: `not on ${clock.day} (runs ${daysWords(s.days)})` };
  if (s.hours && !inHours(s.hours, clock.minutes)) return { open: false, reason: `outside its hours (${s.hours.from}–${s.hours.to})` };
  return { open: true };
}

export function daysWords(d: readonly Day[]): string {
  const set = new Set(d);
  if (DAYS.every((x) => set.has(x))) return "every day";
  if (WEEKDAYS.every((x) => set.has(x)) && set.size === 5) return "Monday to Friday";
  const names: Record<Day, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
  return DAYS.filter((x) => set.has(x)).map((x) => names[x]).join(", ") || "no day";
}

// ---------------------------------------------------------------------------
// Declarations: what can be started, what can be decided
// ---------------------------------------------------------------------------

/** Something a rule can start: an agent, or a job that is not an agent. */
export interface Startable {
  id: string;
  title: string;
  kind: "agent" | "job";
  /** The module it belongs to; absent = the core. */
  module?: string;
  pack?: string;
  supports: TriggerKind[];
  /** Its default trigger. In effect without a rule in the config when it is automatic and `defaultEnabled`. */
  default: Trigger;
  defaultEnabled: boolean;
  /** What one run is about. */
  item: ItemKind;
  /** Decision points that follow a run of it. */
  decisions: string[];
  /** Why it is manual, or what else to know (the table in docs/ARCHITECTURE.md and the side panel show it). */
  why?: string;
  /** Acts outside the swarm: an automatic rule for it has to be allowed explicitly. */
  outward?: boolean;
  /** Further triggers it has by default, each a rule of its own (`<id>:<trigger, dashed>`): e.g. a sync that also runs after a review was posted. */
  also?: Array<{ id: string; trigger: Trigger; enabled: boolean }>;
  /** The stages it works, when it is a stage agent. */
  stages?: string[];
}

/** A point where a person decides today and a policy may decide instead. */
export interface DecisionPoint {
  id: string;
  title: string;
  module?: string;
  pack?: string;
  /** What is decided, in a sentence. */
  what: string;
  /** The startables whose result it decides on (the arrows into it). */
  after: string[];
  /** What it starts when it decides to act (the arrow out of it). */
  performs?: string;
  item: ItemKind;
  /** Acts outside the swarm. */
  outward: boolean;
  /** An automatic decision can be taken back. */
  reversible: boolean;
  /** Said when it cannot. */
  irreversibleNote?: string;
  /** The policy fields it reads. */
  fields: Array<keyof Policy>;
  /** In effect without a rule in the config. Only the core's own points can say so (what was automatic before automation was a model): a module's declaration cannot. */
  defaultEnabled?: boolean;
  /** What will happen without a person, said plainly (shown before an outward rule is saved). */
  consequence: string;
}

/** What a module's definition says about a job of its own (engine/modules.ts `jobs`). */
export interface JobDeclaration {
  id: string;
  title: string;
  supports: TriggerKind[];
  /** As in an agent's frontmatter: "manual", "schedule 10m", "after <id>", "event <name>". */
  default: string;
  defaultEnabled?: boolean;
  /** Further default triggers, written like `default`: each is a rule of its own. */
  also?: string[];
  item?: ItemKind;
  decisions?: string[];
  why?: string;
  /** It acts outside the swarm (posts, writes to the tracker, pushes). A pack's job that says so is off until the person switches its rule on and confirms it. */
  outward?: boolean;
}

/**
 * What a module's definition says about a decision point of its own (engine/modules.ts `decisions`).
 * It cannot switch itself on: a decision point a module brings is decided by a person until the person
 * gives it a rule (and, when it acts outside the swarm, confirms what that means).
 */
export type DecisionDeclaration = Omit<DecisionPoint, "module" | "pack" | "defaultEnabled">;
type CoreDecisionDeclaration = Omit<DecisionPoint, "module" | "pack">;

/** The jobs of the core that are not agents. */
export const CORE_JOBS: JobDeclaration[] = [
  { id: "tick", title: "Lifecycle tick: discover, apply decisions, dispatch", supports: ["manual", "schedule", "webhook", "slack"], default: "schedule 15m daily", defaultEnabled: true },
  { id: "recovery", title: "Resume interrupted runs", supports: ["manual", "event"], default: "event run.interrupted", defaultEnabled: true, item: "work-item", why: "Manual = the Resume button only." },
  { id: "directive-runner", title: "Carry out an instruction", supports: ["manual"], default: "manual", item: "work-item", why: "It does what a person typed for one work item: there is nothing to start it from but that instruction." },
  { id: "inquiry-answerer", title: "Answer a question about a work item", supports: ["manual"], default: "manual", item: "work-item", why: "It answers a question a person asked." },
];

const PR_ACTION_FIELDS: Array<keyof Policy> = ["repos", "labels", "excludeLabels", "maxChangedLines", "minMinutesBetween"];

/** The decision points of the core's own modules. A gate and a sign-off are declared per stage (`stageDecisions`). */
export const MODULE_DECISIONS: Record<string, CoreDecisionDeclaration[]> = {
  reviewRequests: [
    {
      id: "review.post",
      title: "Post the review draft",
      what: "Whether a finished review draft is posted, and as what.",
      after: ["pr-reviewer"],
      performs: "review-poster",
      item: "review-request",
      outward: true,
      reversible: false,
      irreversibleNote: "A posted review cannot be taken back from here: dismiss it on the code host.",
      fields: ["post", "blockingSeverities", "allowRequestChanges", "verdicts", "authors", "repos", "maxChangedLines", "requestedFrom"],
      consequence: "Reviews will be posted on the code host in your name, as approvals, without you reading the draft first.",
    },
  ],
  teamPool: [
    {
      id: "backlog.claim",
      title: "Claim a backlog issue",
      what: "Whether a new backlog candidate is taken into the lifecycle.",
      after: ["tracker-discovery"],
      item: "work-item",
      outward: true,
      reversible: false,
      irreversibleNote: "The issue is assigned to you on the tracker: unassign it there, or park the work item.",
      fields: ["labels", "excludeLabels", "teams", "maxPriority", "maxEstimate", "maxInProgress"],
      consequence: "Matching backlog issues will be assigned to you on the tracker and worked by the agents without you choosing them.",
    },
  ],
  myPullRequests: [
    {
      id: "pr.update-branch",
      title: "Update a branch that is only behind",
      what: "Whether the base is merged into a pull request whose only blocker is being behind.",
      after: ["my-prs-sync", "my-prs-status", "pr-doctor"],
      performs: "pr-doctor",
      item: "pull-request",
      outward: true,
      reversible: false,
      irreversibleNote: "The branch was updated on the code host.",
      fields: ["repos", "labels", "excludeLabels"],
      defaultEnabled: true,
      consequence: "The base branch will be merged into your pull requests on the code host when being behind is all that blocks them.",
    },
    ...(
      [
        ["pr.rebase", "Rebase a pull request with conflicts", "Whether a pull request that got conflicts is rebased.", "Your pull requests will be rebased and force-pushed (with lease) when they get conflicts."],
        ["pr.fix-checks", "Fix failing checks", "Whether an agent fixes a pull request whose checks failed.", "An agent will change code and push to your pull requests when their checks fail."],
        ["pr.address-review", "Address a review", "Whether an agent addresses a review that requested changes.", "An agent will change code and push to your pull requests when a reviewer requests changes."],
      ] as const
    ).map(
      ([id, title, what, consequence]): CoreDecisionDeclaration => ({
        id,
        title,
        what,
        after: ["my-prs-sync", "my-prs-status"],
        performs: "pr-doctor",
        item: "pull-request",
        outward: true,
        reversible: false,
        irreversibleNote: "Commits were pushed to the pull request's branch.",
        fields: PR_ACTION_FIELDS,
        consequence,
      }),
    ),
  ],
};

/** The id of the rule and decision point of a stage a person decides. */
export const gatePoint = (stage: string): string => `gate:${stage}`;
export const signoffPoint = (stage: string): string => `signoff:${stage}`;
/** The id of the startable (and of its rule) that is "the agent of this stage, started by the tick". */
export const stageTarget = (stage: string): string => `stage:${stage}`;

interface StageLike {
  id: string;
  label: string;
  kind: string;
  agent?: string;
  until?: string;
}

/** The decision points the lifecycle has: one per gate, one per sign-off. */
export function stageDecisions(stages: readonly StageLike[]): DecisionPoint[] {
  const out: DecisionPoint[] = [];
  for (const s of stages) {
    if (s.kind === "gate") {
      out.push({
        id: gatePoint(s.id),
        title: `Approve: ${s.label}`,
        what: `Whether a work item waiting in "${s.label}" is approved.`,
        after: [],
        item: "work-item",
        outward: false,
        reversible: true,
        fields: ["noOpenQuestions", "maxRisk", "maxSize", "maxRepos", "labels", "excludeLabels"],
        consequence: `Work items will pass "${s.label}" without your approval when the policy holds.`,
      });
    } else if (s.kind === "wait" && s.until === "signoff") {
      out.push({
        id: signoffPoint(s.id),
        title: `Sign off: ${s.label}`,
        what: `Whether a work item waiting in "${s.label}" is signed off.`,
        after: [],
        item: "work-item",
        outward: false,
        reversible: true,
        fields: ["labels", "excludeLabels"],
        consequence: `Work items will pass "${s.label}" without your sign-off when their release test passed.`,
      });
    }
  }
  return out;
}

/** A trigger written in a definition: "manual", "stage", "schedule", "schedule 10m", "schedule 15m daily", "after a, b", "event <name>". A last word "off" = declared, and switched off until a rule switches it on. */
export function parseTriggerText(text: string): { trigger?: Trigger; off?: boolean; problem?: string } {
  const off = /\soff$/.test(text.trim());
  const parsed = parseTriggerWords(off ? text.trim().replace(/\s+off$/, "") : text);
  return off && parsed.trigger ? { ...parsed, off: true } : parsed;
}

function parseTriggerWords(text: string): { trigger?: Trigger; problem?: string } {
  const t = text.trim();
  const [kind, ...rest] = t.split(/\s+/);
  const arg = rest.join(" ").trim();
  switch (kind) {
    case "manual":
    case "stage":
      return arg ? { problem: `"${kind}" takes nothing after it` } : { trigger: { kind } };
    case "schedule": {
      const [every, when] = arg.split(/\s+/).filter(Boolean);
      if (every && !(durationMs(every) > 0)) return { problem: `"${every}" is not an interval such as 15m` };
      if (when && when !== "daily" && when !== "weekdays") return { problem: `after the interval comes "daily" or "weekdays", not "${when}"` };
      return { trigger: { kind: "schedule", ...(every ? { every } : {}), ...(when ? { days: when === "daily" ? ALL_DAYS : WEEKDAYS } : {}) } };
    }
    case "after": {
      const of = arg.split(",").map((s) => s.trim()).filter(Boolean);
      return of.length ? { trigger: { kind: "after", of } } : { problem: '"after" needs the id of a job or agent' };
    }
    case "event":
      return (EVENT_NAMES as string[]).includes(arg) ? { trigger: { kind: "event", event: arg as EventName } } : { problem: `"${arg}" is not an event (${EVENT_NAMES.join(", ")})` };
    default:
      return { problem: `"${t}" is not a trigger (manual, stage, schedule [interval] [daily|weekdays], after <id>, event <name>)` };
  }
}

/** What an agent's frontmatter says about how it is started (`triggers:`). */
export interface AgentTriggers {
  supports: TriggerKind[];
  default: Trigger;
  /** False when the default is declared "off". */
  defaultEnabled: boolean;
  decisions: string[];
  /** What one run of it is about (`item:`): a work item, a pull request, a review request. Absent: a stage agent's work item, nothing for a job. */
  item?: ItemKind;
  why?: string;
  /** Further default triggers (`also:`, several separated by ";"), each a rule of its own. */
  also?: Array<{ trigger: Trigger; enabled: boolean }>;
  /** `outward: true` — it acts outside the swarm. A pack's agent is also taken to when it asks for a capability that writes. */
  outward?: boolean;
}

const ITEM_KINDS: readonly ItemKind[] = ["work-item", "pull-request", "review-request", "none"];

/** Parse the `triggers:` block of an agent's frontmatter. `problems` is empty when it is sound. */
export function parseAgentTriggers(block: unknown): { triggers?: AgentTriggers; problems: string[] } {
  const problems: string[] = [];
  if (block === undefined) return { problems };
  if (typeof block !== "object" || block === null) return { problems: ['frontmatter: "triggers" takes "supports:" and "default:" lines indented under it'] };
  const f = block as Record<string, string>;
  for (const k of Object.keys(f)) if (!["supports", "default", "decisions", "item", "why", "also", "outward"].includes(k)) problems.push(`frontmatter: triggers.${k} is not known (use supports, default, also, decisions, item, why, outward)`);
  if (f.outward !== undefined && f.outward !== "true" && f.outward !== "false") problems.push('frontmatter: triggers.outward is "true" or "false"');
  if (f.item !== undefined && !(ITEM_KINDS as readonly string[]).includes(f.item)) problems.push(`frontmatter: triggers.item: "${f.item}" is not one of ${ITEM_KINDS.join(", ")}`);
  const list = (v: string | undefined) => (v ?? "").replace(/^\[(.*)\]$/, "$1").split(",").map((s) => s.trim()).filter(Boolean);
  const supports = list(f.supports);
  for (const k of supports) if (!(TRIGGER_KINDS as readonly string[]).includes(k)) problems.push(`frontmatter: triggers.supports: "${k}" is not a trigger kind (${TRIGGER_KINDS.join(", ")})`);
  if (!supports.length) problems.push("frontmatter: triggers.supports must list at least one trigger kind");
  const parsed = parseTriggerText(f.default ?? "");
  if (!f.default) problems.push('frontmatter: triggers.default is required (e.g. "manual", "stage", "schedule 10m", "after <id>")');
  else if (parsed.problem) problems.push(`frontmatter: triggers.default: ${parsed.problem}`);
  else if (parsed.trigger && supports.length && !supports.includes(parsed.trigger.kind)) problems.push(`frontmatter: triggers.default is "${parsed.trigger.kind}", which triggers.supports does not list`);
  const also = parseAlso((f.also ?? "").split(";"), supports, "frontmatter: triggers.also", problems);
  if (problems.length || !parsed.trigger) return { problems };
  return {
    triggers: {
      supports: supports as TriggerKind[],
      default: parsed.trigger,
      defaultEnabled: isAutomatic(parsed.trigger) && !parsed.off,
      decisions: list(f.decisions),
      ...(f.item ? { item: f.item as ItemKind } : {}),
      ...(f.why ? { why: f.why } : {}),
      ...(also.length ? { also } : {}),
      ...(f.outward === "true" ? { outward: true } : {}),
    },
    problems,
  };
}

/** Further default triggers as written ("after review-poster", "event pr.merged off"). */
function parseAlso(texts: readonly string[], supports: readonly string[], at: string, problems: string[]): Array<{ trigger: Trigger; enabled: boolean }> {
  const out: Array<{ trigger: Trigger; enabled: boolean }> = [];
  for (const text of texts.map((t) => t.trim()).filter(Boolean)) {
    const p = parseTriggerText(text);
    if (p.problem || !p.trigger) problems.push(`${at}: ${p.problem ?? `"${text}" is not a trigger`}`);
    else if (!isAutomatic(p.trigger)) problems.push(`${at}: "${text}" starts nothing by itself (a further trigger is schedule, after or event)`);
    else if (supports.length && !supports.includes(p.trigger.kind)) problems.push(`${at}: "${p.trigger.kind}" is not among the trigger kinds it supports`);
    else out.push({ trigger: p.trigger, enabled: !p.off });
  }
  return out;
}

/** The id of the rule of a further default trigger: `<target>:<trigger, dashed>`. */
export const alsoRuleId = (target: string, t: Trigger): string =>
  `${target}:${(t.kind === "after" ? `after ${t.of.join(" ")}` : t.kind === "event" ? `on ${t.event}` : t.kind === "schedule" ? `every ${t.every ?? "shared"}` : t.kind).replace(/[^A-Za-z0-9_.]+/g, "-")}`;

export interface Catalog {
  startables: Startable[];
  decisions: DecisionPoint[];
}

export interface CatalogInput {
  /** The agents in use (the core's and those of the enabled packs). */
  /** The agent definitions (engine/agents.ts), as far as the catalog reads them. */
  agents: Array<{ id: string; description: string; job?: string; pack?: string; triggers?: AgentTriggers; capabilities?: { required: string[]; optional: string[] } }>;
  /** The lifecycle's stages, in order. */
  stages: readonly StageLike[];
  /** Every installed module. */
  modules: readonly ModuleDefinition[];
  /** Whether a module runs. */
  moduleOn: (id: string) => boolean;
  /** What an agent is called. */
  agentTitle?: (id: string) => string;
  /**
   * Whether a capability changes something outside the swarm (engine/connectors.ts `CAPABILITIES[..].write`).
   * A pack's agent that asks for one is outward. Not given: every capability of a pack's agent counts as one.
   */
  isWriteCapability?: (capability: string) => boolean;
}

const AUTOMATIC: ReadonlySet<TriggerKind> = new Set(["schedule", "after", "event", "webhook", "slack"]);
export const isAutomatic = (t: Trigger | undefined): boolean => !!t && AUTOMATIC.has(t.kind);

/** Everything that can be started or decided under this config: the modules that are off bring nothing. */
export function buildCatalog(input: CatalogInput): Catalog {
  const startables: Startable[] = [];
  const decisions: DecisionPoint[] = [];
  const moduleOf = (agent: string) => input.modules.find((m) => (m.agents ?? []).includes(agent));
  // What a pack brings that acts outside the swarm never starts by its own declaration: its rule is there, switched off, for the person to switch on and confirm.
  const mayDefault = (pack: string | undefined, outward: boolean): boolean => !(pack && outward);
  const alsoOf = (id: string, list: Array<{ trigger: Trigger; enabled: boolean }> | undefined, allowed: boolean): { also?: Startable["also"] } =>
    list?.length ? { also: list.map((a) => ({ id: alsoRuleId(id, a.trigger), trigger: a.trigger, enabled: a.enabled && allowed })) } : {};
  const fromJob = (j: JobDeclaration, module?: ModuleDefinition): Startable => {
    const parsed = parseTriggerText(j.default);
    const trigger: Trigger = parsed.trigger ?? { kind: "manual" };
    const allowed = mayDefault(module?.pack, j.outward === true);
    return {
      id: j.id,
      title: j.title,
      kind: "job",
      ...(module ? { module: module.id, ...(module.pack ? { pack: module.pack } : {}) } : {}),
      supports: j.supports,
      default: trigger,
      defaultEnabled: (j.defaultEnabled ?? (isAutomatic(trigger) && !parsed.off)) && allowed,
      item: j.item ?? "none",
      decisions: j.decisions ?? [],
      ...(j.why ? { why: j.why } : {}),
      ...(j.outward ? { outward: true } : {}),
      ...alsoOf(j.id, parseAlso(j.also ?? [], j.supports, "", []), allowed),
    };
  };
  for (const j of CORE_JOBS) startables.push(fromJob(j));
  for (const a of input.agents) {
    const module = moduleOf(a.id);
    if (module && !input.moduleOn(module.id)) continue;
    const t = a.triggers;
    const stages = input.stages.filter((s) => s.kind === "agent" && s.agent === a.id).map((s) => s.id);
    const def: Trigger = t?.default ?? (a.job ? { kind: "manual" } : { kind: "stage" });
    const pack = a.pack ?? module?.pack;
    const caps = [...(a.capabilities?.required ?? []), ...(a.capabilities?.optional ?? [])].flatMap((c) => c.split("|").map((x) => x.trim()).filter(Boolean));
    const outward = t?.outward === true || (!!pack && caps.some((c) => (input.isWriteCapability ? input.isWriteCapability(c) : true)));
    const allowed = mayDefault(pack, outward);
    startables.push({
      id: a.id,
      title: input.agentTitle?.(a.id) ?? a.id,
      kind: "agent",
      ...(module ? { module: module.id } : {}),
      ...(pack ? { pack } : {}),
      supports: t?.supports ?? (a.job ? ["manual"] : ["stage", "manual"]),
      default: def,
      defaultEnabled: t ? t.defaultEnabled && allowed : false,
      item: t?.item ?? (a.job ? "none" : "work-item"),
      decisions: t?.decisions ?? [],
      ...(t?.why ? { why: t.why } : {}),
      ...(outward ? { outward: true } : {}),
      ...alsoOf(a.id, t?.also, allowed),
      ...(stages.length ? { stages } : {}),
    });
  }
  for (const m of input.modules) {
    if (!input.moduleOn(m.id)) continue;
    for (const j of m.jobs ?? []) if (!startables.some((s) => s.id === j.id)) startables.push(fromJob(j, m));
    // The core's own points only, and only for a core module: a module's declaration cannot bring a decision that is already switched on.
    for (const d of m.pack ? [] : (MODULE_DECISIONS[m.id] ?? [])) {
      if (!decisions.some((x) => x.id === d.id)) decisions.push({ ...d, module: m.id });
    }
    for (const declared of m.decisions ?? []) {
      const { defaultEnabled: _ignored, ...d } = declared as CoreDecisionDeclaration;
      void _ignored;
      if (!decisions.some((x) => x.id === d.id)) decisions.push({ ...d, module: m.id, ...(m.pack ? { pack: m.pack } : {}) });
    }
  }
  decisions.unshift(...stageDecisions(input.stages));
  return { startables, decisions };
}

// ---------------------------------------------------------------------------
// Rules in effect
// ---------------------------------------------------------------------------

export interface EffectiveRule extends Rule {
  id: string;
  /** "start" = it starts its target on its trigger; "decide" = it decides its target by its policy. */
  does: "start" | "decide";
  /** Where the rule comes from: the config, or the declared default of its target. */
  source: "config" | "default";
  /** What is wrong with it: such a rule is not in effect. */
  problems: string[];
}

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What is wrong with one rule as it would take effect. */
export function ruleProblems(id: string, rule: Partial<Rule>, catalog: Catalog, cfg: Pick<AutomationConfig, "hooks">, stageIds: readonly string[] = []): string[] {
  const out: string[] = [];
  if (!RULE_ID_RE.test(id)) out.push("its id must be a lowercase letter, then letters, digits and . _ : -");
  if (typeof rule.target !== "string" || !rule.target) return [...out, "it needs a target: the agent, job or decision it is about"];
  const stage = /^stage:(.+)$/.exec(rule.target)?.[1];
  const decision = catalog.decisions.find((d) => d.id === rule.target);
  const startable = catalog.startables.find((s) => s.id === rule.target);
  if (stage !== undefined) {
    if (stageIds.length && !stageIds.includes(stage)) out.push(`'${stage}' is not a stage of the workflow`);
    if (!rule.trigger || (rule.trigger.kind !== "stage" && rule.trigger.kind !== "manual")) out.push("a stage's agent is started by the tick (stage) or by a person (manual)");
    return out;
  }
  if (decision) {
    if (rule.trigger) out.push("a decision has a policy, not a trigger");
    if (rule.enabled && decision.outward && rule.outward !== true && rule.dryRun !== true) out.push(`it acts outside the swarm (${decision.consequence}) — not in effect until you confirm it on this machine (Settings → Workflow, or save it with confirmOutward), or keep it a dry run`);
    for (const k of Object.keys(rule.policy ?? {})) if (!decision.fields.includes(k as keyof Policy) && k !== "params") out.push(`policy.${k} is not something '${decision.id}' reads (${decision.fields.join(", ")})`);
    return out;
  }
  if (!startable) return [...out, `'${rule.target}' is not an agent, a job or a decision of this installation (a module that is off brings none)`];
  const t = rule.trigger;
  if (!t) return [...out, "it needs a trigger"];
  if (!startable.supports.includes(t.kind)) out.push(`'${startable.id}' cannot be started by "${t.kind}" (it supports ${startable.supports.join(", ")})`);
  if (t.kind === "stage") out.push('"stage" is the trigger of a stage of the workflow (target "stage:<id>")');
  if (t.kind === "schedule") {
    if (t.every !== undefined && !(durationMs(t.every) > 0)) out.push('trigger.every must be an interval such as "15m" (switch the rule off to stop it)');
    if (t.timezone !== undefined && !isTimeZone(t.timezone)) out.push(`trigger.timezone: '${t.timezone}' is not a time zone (e.g. "Europe/Oslo")`);
    if (t.hours?.timezone !== undefined && !isTimeZone(t.hours.timezone)) out.push(`trigger.hours.timezone: '${t.hours.timezone}' is not a time zone`);
  }
  if (t.kind === "after") {
    if (!Array.isArray(t.of) || !t.of.length) out.push("trigger.of must name what it runs after");
    for (const of of t.of ?? []) {
      if (of === rule.target) out.push("it cannot run after itself");
      else if (!catalog.startables.some((s) => s.id === of)) out.push(`trigger.of: '${of}' is not an agent or a job of this installation`);
    }
  }
  if (t.kind === "event" && !(EVENT_NAMES as string[]).includes(t.event)) out.push(`trigger.event: '${String(t.event)}' is not an event`);
  if (t.kind === "webhook" && !Object.prototype.hasOwnProperty.call(cfg.hooks, t.hook ?? "")) out.push(`trigger.hook: there is no webhook '${String(t.hook)}' — create it first`);
  if (t.kind === "slack") {
    if (!t.pattern && !t.command) out.push("a Slack trigger needs a pattern or a command word");
    if (t.pattern) {
      try {
        new RegExp(t.pattern);
      } catch {
        out.push("trigger.pattern is not a regular expression");
      }
    }
  }
  if (rule.guards?.quietHours?.timezone !== undefined && !isTimeZone(rule.guards.quietHours.timezone)) out.push(`guards.quietHours.timezone: '${rule.guards.quietHours.timezone}' is not a time zone`);
  if (rule.enabled && startable.outward && isAutomatic(t) && rule.outward !== true && rule.dryRun !== true) out.push('it acts outside the swarm — not in effect until you confirm it on this machine (Settings → Workflow, or save it with confirmOutward), or keep it a dry run');
  return out;
}

/** After-chains that end where they began. */
export function cycleProblems(rules: readonly EffectiveRule[]): string[] {
  const next = new Map<string, string[]>();
  for (const r of rules) {
    if (!r.enabled || r.trigger?.kind !== "after") continue;
    for (const of of r.trigger.of) next.set(of, [...(next.get(of) ?? []), r.target]);
  }
  const out: string[] = [];
  const walk = (at: string, path: string[]): void => {
    for (const to of next.get(at) ?? []) {
      if (path.includes(to)) {
        const loop = [...path.slice(path.indexOf(to)), to].join(" → ");
        if (!out.some((o) => o.includes(loop))) out.push(`these runs would start each other for ever: ${loop}`);
      } else if (path.length < 50) walk(to, [...path, to]);
    }
  };
  for (const start of next.keys()) walk(start, [start]);
  return out;
}

/**
 * The rules in effect: the declared default of every startable and decision
 * point of the catalog, with the config's rules laid over them (a rule of the
 * config with the id of a default changes that default; any other id is a
 * rule of its own). A rule about something the catalog does not have (a
 * module that is off) is left out. `stageIds` = the stages an agent works.
 */
export function effectiveRules(cfg: AutomationConfig, catalog: Catalog, stageIds: readonly string[] = []): EffectiveRule[] {
  const out = new Map<string, EffectiveRule>();
  const put = (id: string, rule: Rule, source: EffectiveRule["source"]) => {
    const does: EffectiveRule["does"] = catalog.decisions.some((d) => d.id === rule.target) ? "decide" : "start";
    out.set(id, { ...rule, id, does, source, problems: [] });
  };
  // An agent that works stages has no rule of its own: each of its stages has one (`stage:<id>`).
  for (const s of catalog.startables) {
    // What a pack brings that acts outside the swarm is never on by its declaration alone, however the catalog was built.
    const may = !(s.pack && s.outward);
    if (s.default.kind !== "stage") put(s.id, { enabled: s.defaultEnabled && may, target: s.id, trigger: s.default }, "default");
    for (const a of s.also ?? []) put(a.id, { enabled: a.enabled && may, target: s.id, trigger: a.trigger }, "default");
  }
  for (const d of catalog.decisions) {
    // Only a point of the core can be on without a rule (what was automatic before): then it carries the allowance it always had.
    const on = d.defaultEnabled === true && !d.pack;
    put(d.id, { enabled: on, target: d.id, policy: {}, ...(on && d.outward ? { outward: true } : {}) }, "default");
  }
  for (const id of stageIds) if (!out.has(stageTarget(id))) put(stageTarget(id), { enabled: true, target: stageTarget(id), trigger: { kind: "stage" } }, "default");
  for (const [id, partial] of Object.entries(cfg.rules ?? {})) {
    if (!isObject(partial)) continue;
    const base = out.get(id);
    const target = typeof partial.target === "string" ? partial.target : (base?.target ?? id);
    const known = catalog.startables.some((s) => s.id === target) || catalog.decisions.some((d) => d.id === target) || (target.startsWith("stage:") && stageIds.includes(target.slice(6)));
    if (!known) continue;
    const merged: Rule = {
      enabled: partial.enabled ?? base?.enabled ?? true,
      target,
      ...((partial.trigger ?? base?.trigger) ? { trigger: mergeTrigger(base?.trigger, partial.trigger as Trigger | undefined) } : {}),
      ...((partial.policy ?? base?.policy) ? { policy: { ...(base?.policy ?? {}), ...(partial.policy ?? {}) } } : {}),
      ...(partial.guards ? { guards: partial.guards } : {}),
      ...(partial.dryRun ? { dryRun: true } : {}),
      ...(partial.ask ? { ask: true } : {}),
      ...((partial.outward ?? base?.outward) ? { outward: true } : {}),
    };
    put(id, merged, "config");
  }
  const rules = [...out.values()];
  for (const r of rules) r.problems = ruleProblems(r.id, r, catalog, cfg, stageIds);
  const cycles = cycleProblems(rules.filter((r) => !r.problems.length));
  if (cycles.length) for (const r of rules) if (r.enabled && r.trigger?.kind === "after" && cycles.some((c) => c.includes(r.target))) r.problems.push(...cycles);
  return rules;
}

const TRIGGER_FIELDS: Record<TriggerKind, string[]> = {
  manual: [],
  stage: [],
  schedule: ["every", "days", "hours", "timezone"],
  after: ["of", "items"],
  event: ["event", "filter"],
  webhook: ["hook"],
  slack: ["pattern", "command", "channel"],
};

/** A trigger with only the fields of its kind (layers of the config are merged key by key, so a trigger whose kind was changed still carries the other kind's). */
export function cleanTrigger(t: Trigger): Trigger {
  const keep = TRIGGER_FIELDS[t.kind] ?? [];
  return Object.fromEntries(Object.entries(t).filter(([k, v]) => (k === "kind" || keep.includes(k)) && v !== undefined)) as Trigger;
}

/** A trigger of the config over a default one: the same kind is merged field by field, another kind replaces it. */
function mergeTrigger(base: Trigger | undefined, over: Trigger | undefined): Trigger {
  if (!over) return base as Trigger;
  if (!base) return cleanTrigger(over);
  const kind = over.kind ?? base.kind;
  return cleanTrigger((kind === base.kind ? { ...base, ...over, kind } : { ...over, kind }) as Trigger);
}

/**
 * The fingerprint of a rule as the person confirms it: what it is about, what fires it and its policy. Kept in
 * `automation.consent` of the local config file; a rule whose target, trigger or policy is no longer what was
 * confirmed has no allowance to act outside the swarm.
 */
export function ruleConsent(id: string, rule: Partial<Rule>): string {
  const stable = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(stable) : isObject(v) ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, stable(v[k])])) : v;
  return createHash("sha256")
    .update(JSON.stringify(stable({ target: rule.target ?? id, trigger: rule.trigger ?? null, policy: rule.policy ?? {} })))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Why a tracker write-back that is queued may not be written without a person now, or undefined when it may:
 * the rule that writes them back (`tracker-sync` on `tracker.write_back_queued`) is off, asks first, is a dry
 * run or paused, or automation as a whole is paused. Whoever flushes write-backs (the engine's
 * `tracker-pending`, which the sync jobs read) leaves those the person has not released.
 */
export function writeBackHold(cfg: Pick<AutomationConfig, "paused">, rules: readonly EffectiveRule[], pauses: Readonly<Record<string, unknown>> = {}): string | undefined {
  if (cfg.paused) return "automation is paused";
  const mine = rules.filter((r) => r.does === "start" && r.target === "tracker-sync" && r.trigger?.kind === "event" && r.trigger.event === "tracker.write_back_queued");
  const rule = mine.find((r) => r.enabled && !r.problems.length) ?? mine[0];
  if (!rule) return "no rule writes tracker statuses back";
  if (!rule.enabled) return `the rule ${rule.id} is switched off`;
  if (rule.problems.length) return `the rule ${rule.id} is not valid`;
  if (pauses[rule.id]) return `the rule ${rule.id} is paused`;
  if (rule.dryRun) return `the rule ${rule.id} is a dry run`;
  if (rule.ask) return `the rule ${rule.id} asks first`;
  return undefined;
}

/** What a rule will do without a person, when it acts outside the swarm. Undefined = it does not. */
export function outwardStatement(rule: Pick<Rule, "target" | "trigger">, catalog: Catalog): string | undefined {
  const decision = catalog.decisions.find((d) => d.id === rule.target);
  if (decision) return decision.outward ? decision.consequence : undefined;
  const startable = catalog.startables.find((s) => s.id === rule.target);
  return startable?.outward && isAutomatic(rule.trigger) ? `${startable.title} will act outside the swarm without you starting it.` : undefined;
}

/**
 * The rules that are switched on, would act outside the swarm, and were not confirmed on this machine (or were
 * changed since): they are not in effect. What an import or a pulled profile brings of that kind is listed with
 * what it would do, for the person to confirm — it is never switched on by the file.
 */
export function unconfirmedOutward(rules: readonly EffectiveRule[], catalog: Catalog): Array<{ id: string; statement: string }> {
  const out: Array<{ id: string; statement: string }> = [];
  for (const r of rules) {
    if (!r.enabled || r.dryRun || r.outward === true) continue;
    const statement = outwardStatement(r, catalog);
    if (statement) out.push({ id: r.id, statement });
  }
  return out;
}

/** The rules that start a target, in effect and sound. */
export const startRulesOf = (rules: readonly EffectiveRule[], target: string): EffectiveRule[] => rules.filter((r) => r.does === "start" && r.target === target);
export const decisionRuleOf = (rules: readonly EffectiveRule[], point: string): EffectiveRule | undefined => rules.find((r) => r.does === "decide" && r.target === point);

// ---------------------------------------------------------------------------
// In words
// ---------------------------------------------------------------------------

export function hoursWords(h: HoursWindow | undefined): string {
  return h ? `between ${h.from} and ${h.to}${h.timezone ? ` (${h.timezone})` : ""}` : "";
}

/** A trigger as a short phrase: "Every 15 minutes, every day". */
export function triggerWords(t: Trigger | undefined, shared: AutomationConfig["schedule"], name: (id: string) => string = (id) => id): string {
  if (!t) return "No trigger";
  switch (t.kind) {
    case "manual":
      return "Started by a person";
    case "stage":
      return "Started by the tick for each item in its stage";
    case "schedule": {
      const s = resolvedSchedule(t, shared);
      const tz = s.timezone ? ` (${s.timezone})` : "";
      return `Every ${durationWords(s.everyMs)}, ${daysWords(s.days)}${s.hours ? `, ${hoursWords({ from: s.hours.from, to: s.hours.to })}` : ""}${tz}${t.every === undefined ? " — the shared cadence" : ""}`;
    }
    case "after":
      return `After ${t.of.map(name).join(" or ")} finishes${t.items && t.items !== "all" ? `, for each ${t.items} item` : t.items === "all" ? ", for each item" : ""}`;
    case "event":
      return `When: ${EVENTS[t.event]?.toLowerCase() ?? t.event}${filterWords(t.filter) ? ` (${filterWords(t.filter)})` : ""}`;
    case "webhook":
      return `When the webhook '${t.hook}' is called`;
    case "slack":
      return t.command ? `On the Slack command "${t.command}"` : `On a Slack message matching /${t.pattern}/${t.channel ? ` in ${t.channel}` : ""}`;
  }
}

/** The one-word badge of a trigger. */
export function triggerBadge(t: Trigger | undefined): string {
  if (!t) return "none";
  return { manual: "manual", stage: "tick", schedule: "schedule", after: "after", event: "event", webhook: "webhook", slack: "slack" }[t.kind];
}

export function filterWords(f: Filter | undefined): string {
  if (!f) return "";
  const parts: string[] = [];
  if (f.stages?.length) parts.push(`stage ${f.stages.join(" or ")}`);
  if (f.repos?.length) parts.push(`in ${f.repos.join(", ")}`);
  if (f.authors?.length) parts.push(`by ${f.authors.join(", ")}`);
  if (f.labels?.length) parts.push(`labelled ${f.labels.join(" or ")}`);
  if (f.statusCategories?.length) parts.push(`status ${f.statusCategories.join(" or ")}`);
  if (f.requestedFrom?.length) parts.push(`asked of ${f.requestedFrom.map((x) => (x === "me" ? "me" : "my team")).join(" or ")}`);
  if (f.maxChangedLines !== undefined) parts.push(`at most ${f.maxChangedLines} changed lines`);
  if (f.maxChangedFiles !== undefined) parts.push(`at most ${f.maxChangedFiles} changed files`);
  return parts.join(", ");
}

export function guardWords(g: Guards | undefined): string[] {
  if (!g) return [];
  const out: string[] = [];
  if (g.maxPerHour !== undefined) out.push(`at most ${g.maxPerHour} an hour`);
  if (g.maxPerDay !== undefined) out.push(`at most ${g.maxPerDay} a day`);
  if (g.dailyBudgetUsd !== undefined) out.push(`at most $${g.dailyBudgetUsd} a day`);
  if (g.singleFlight) out.push(`one at a time (${g.singleFlight})`);
  if (g.quietHours) out.push(`not ${hoursWords(g.quietHours)}`);
  return out;
}

const RISK_ORDER = ["low", "medium", "high"];
const SIZE_ORDER = ["S", "M", "L", "XL"];

/** A decision's policy as a sentence. */
export function policyWords(point: DecisionPoint, rule: Pick<Rule, "enabled" | "policy" | "dryRun" | "ask"> | undefined): string {
  if (!rule?.enabled) return "Decided by a person";
  const p = rule.policy ?? {};
  const parts: string[] = [];
  if (point.id === "review.post") {
    const blocking = (p.blockingSeverities ?? ["blocker", "major"]).join(" or ");
    const comment = (p.verdicts ?? ["approve"]).includes("comment");
    parts.push(`posted as an approval${p.post === "approve-with-comments" ? " with the draft's minor comments" : ""} when the reviewer's verdict is approve${comment ? ' or "comment"' : ""} and the draft has no ${blocking} finding`);
    if (comment) parts.push('a draft the reviewer only commented on, without approving, is approved in your name');
    if (p.allowRequestChanges) parts.push('a "request changes" verdict is posted as that');
    else parts.push("anything else is left for you");
  } else if (point.id.startsWith("gate:")) {
    const conds: string[] = [];
    if (p.noOpenQuestions !== false) conds.push("no question is open");
    if (p.maxRisk) conds.push(`the risk is at most ${p.maxRisk}`);
    if (p.maxSize) conds.push(`the size is at most ${p.maxSize}`);
    if (p.maxRepos !== undefined) conds.push(`at most ${p.maxRepos} ${p.maxRepos === 1 ? "repository is" : "repositories are"} touched`);
    parts.push(`approved when ${conds.join(" and ") || "it gets there"}`);
  } else if (point.id.startsWith("signoff:")) {
    parts.push("signed off when the last release test passed");
  } else if (point.id === "backlog.claim") {
    const conds: string[] = [];
    if (p.maxPriority !== undefined) conds.push(`its priority is ${p.maxPriority} or more urgent`);
    if (p.teams?.length) conds.push(`it is in ${p.teams.join(" or ")}`);
    if (p.maxEstimate !== undefined) conds.push(`its estimate is at most ${p.maxEstimate}`);
    if (p.maxInProgress !== undefined) conds.push(`fewer than ${p.maxInProgress} work items are in progress`);
    parts.push(`claimed when ${conds.join(" and ") || "it appears"}`);
  } else {
    parts.push(point.title.toLowerCase());
    if (p.minMinutesBetween !== undefined) parts.push(`at most once every ${p.minMinutesBetween} minutes for a pull request`);
  }
  if (p.authors?.length) parts.push(`only from ${p.authors.join(", ")}`);
  if (p.repos?.length) parts.push(`only in ${p.repos.join(", ")}`);
  if (p.requestedFrom?.length) parts.push(`only when asked of ${p.requestedFrom.map((x) => (x === "me" ? "me" : "my team")).join(" or ")}`);
  if (p.labels?.length) parts.push(`only labelled ${p.labels.join(" or ")}`);
  if (p.excludeLabels?.length) parts.push(`never labelled ${p.excludeLabels.join(" or ")}`);
  if (p.maxChangedLines !== undefined) parts.push(`at most ${p.maxChangedLines} changed lines`);
  const text = parts.join("; ");
  return `${rule.dryRun ? "Dry run — would be " : rule.ask ? "Asks first — when you say so: " : "Automatic: "}${text}`;
}

// ---------------------------------------------------------------------------
// Conditions: filters and policies
// ---------------------------------------------------------------------------

/** One thing a rule looked at, and what it found. */
export interface Condition {
  id: string;
  /** What is required, in words. */
  label: string;
  /** What was found. */
  value: string;
  ok: boolean;
}

export interface Evaluation {
  pass: boolean;
  conditions: Condition[];
}

const cond = (id: string, label: string, value: unknown, ok: boolean): Condition => ({ id, label, value: String(value), ok });
const lower = (a: readonly unknown[] | undefined): string[] => (a ?? []).filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase());
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : typeof v === "string" && v ? [v] : []);

/** Whether an item's facts pass a trigger's filter, condition by condition. A filter on a fact the item does not have fails. */
export function matchFilter(filter: Filter | undefined, facts: Record<string, unknown> = {}): Evaluation {
  const c: Condition[] = [];
  if (!filter) return { pass: true, conditions: c };
  const any = (id: string, label: string, want: string[] | undefined, have: string[]) => {
    if (!want?.length) return;
    const w = lower(want);
    c.push(cond(id, `${label}: ${want.join(", ")}`, have.join(", ") || "none", lower(have).some((h) => w.includes(h))));
  };
  any("stages", "stage is one of", filter.stages, listOf(facts.stage));
  any("repos", "repository is one of", filter.repos, [...listOf(facts.repo), ...listOf(facts.repos), ...listOf(facts.project)]);
  any("authors", "author is one of", filter.authors, listOf(facts.author));
  any("labels", "has a label of", filter.labels, listOf(facts.labels));
  any("statusCategories", "tracker status category is one of", filter.statusCategories, listOf(facts.statusCategory));
  any("requestedFrom", "asked of", filter.requestedFrom, listOf(facts.requestedFrom));
  const max = (id: string, label: string, limit: number | undefined, have: unknown) => {
    if (limit === undefined) return;
    c.push(cond(id, `${label} at most ${limit}`, typeof have === "number" ? have : "unknown", typeof have === "number" && have <= limit));
  };
  max("maxChangedLines", "changed lines", filter.maxChangedLines, facts.changedLines);
  max("maxChangedFiles", "changed files", filter.maxChangedFiles, facts.changedFiles);
  return { pass: c.every((x) => x.ok), conditions: c };
}

interface DraftLike {
  status: string;
  verdict: string;
  headSha?: string;
  stale?: boolean;
  findings: Array<{ id: string; severity: string; selected: boolean }>;
}
interface RequestLike {
  id: string;
  author?: string;
  owner?: string;
  repo?: string;
  headSha?: string;
  additions?: number;
  deletions?: number;
  requestedFrom?: string[];
  draft?: boolean;
}

export interface ReviewPostEvaluation extends Evaluation {
  /** What to post when it passes. */
  action?: { event: "APPROVE" | "REQUEST_CHANGES"; findingIds: string[] };
}

/**
 * The review auto-post policy on one draft. Passes only when every condition
 * holds; the default never posts "request changes".
 */
export function evaluateReviewPost(draft: DraftLike | null | undefined, request: RequestLike | null | undefined, policy: Policy = {}, me?: string): ReviewPostEvaluation {
  const c: Condition[] = [];
  if (!draft) return { pass: false, conditions: [cond("draft", "there is a review draft", "none", false)] };
  c.push(cond("ready", "the draft is ready", draft.status, draft.status === "ready"));
  c.push(cond("listed", "the pull request is still in the review requests", request ? "listed" : "not listed", !!request));
  // A fact that is missing is not a fact that holds: without both commits, or without knowing who the author and the person are, nothing is posted.
  const known = !!request?.headSha && !!draft.headSha;
  const moved = known && request!.headSha !== draft.headSha;
  c.push(cond("fresh", "the pull request has not changed since the review", draft.stale ? "the draft is stale" : !known ? "unknown: the commit of the draft or of the pull request is not recorded" : moved ? "new commits since the review" : "unchanged", !draft.stale && known && !moved));
  const mine = !!me && !!request?.author && request.author.toLowerCase() === me.toLowerCase();
  c.push(
    cond(
      "notOwn",
      "it is not your own pull request",
      !me ? "unknown: your login on the code host is not set (identity.codeHostLogin)" : !request?.author ? "unknown: the author is not recorded" : `by ${request.author}`,
      !!me && !!request?.author && !mine,
    ),
  );
  if (request?.draft !== undefined) c.push(cond("notDraft", "it is not a draft pull request", request.draft ? "a draft" : "open for review", !request.draft));
  const blockingSeverities = policy.blockingSeverities ?? ["blocker", "major"];
  const blocking = draft.findings.filter((f) => blockingSeverities.includes(f.severity));
  c.push(cond("noBlocking", `no ${blockingSeverities.join(" or ")} finding`, blocking.length ? `${blocking.length} (${blocking.map((f) => `${f.id}: ${f.severity}`).join(", ")})` : "none", blocking.length === 0 || (policy.allowRequestChanges === true && draft.verdict === "request_changes")));
  const requestChanges = draft.verdict === "request_changes";
  // The reviewer's own verdict is not upgraded: a draft it did not approve is approved only when the policy says a "comment" verdict may be.
  const approving = policy.verdicts?.length ? policy.verdicts : ["approve"];
  const wanted = [...approving, ...(policy.allowRequestChanges ? ["request_changes"] : [])];
  c.push(cond("verdict", `the reviewer's verdict is ${wanted.map((v) => v.replace("_", " ")).join(" or ")}`, draft.verdict, requestChanges ? policy.allowRequestChanges === true : (approving as string[]).includes(draft.verdict)));
  const filter = matchFilter(
    // Unless the policy says otherwise, only a review that is asked of the person or their team: not one they already gave, nor one they only watch.
    { ...(policy.authors?.length ? { authors: policy.authors } : {}), ...(policy.repos?.length ? { repos: policy.repos } : {}), requestedFrom: policy.requestedFrom?.length ? policy.requestedFrom : ["me", "team"], ...(policy.maxChangedLines !== undefined ? { maxChangedLines: policy.maxChangedLines } : {}) },
    {
      author: request?.author,
      repo: request?.owner && request?.repo ? `${request.owner}/${request.repo}` : undefined,
      repos: request?.repo,
      requestedFrom: request?.requestedFrom,
      changedLines: request && typeof request.additions === "number" && typeof request.deletions === "number" ? request.additions + request.deletions : undefined,
    },
  );
  c.push(...filter.conditions);
  const pass = c.every((x) => x.ok);
  if (!pass) return { pass, conditions: c };
  if (requestChanges) return { pass, conditions: c, action: { event: "REQUEST_CHANGES", findingIds: draft.findings.filter((f) => f.selected).map((f) => f.id) } };
  const comments = policy.post === "approve-with-comments" ? draft.findings.filter((f) => f.selected && !blockingSeverities.includes(f.severity)).map((f) => f.id) : [];
  return { pass, conditions: c, action: { event: "APPROVE", findingIds: comments } };
}

interface WorkItemLike {
  key: string;
  stage: string;
  questions?: Array<{ answer?: string }>;
  gates?: Array<{ id: string; status: string }>;
  repos?: string[];
  labels?: string[];
  priority?: number;
  estimate?: number;
  team?: string;
  assessment?: { risk?: string; size?: string };
  testRuns?: Array<{ result: string }>;
  testReport?: { verdict?: string; iterations?: Array<{ result: string }> };
}

function labelConditions(c: Condition[], policy: Policy, labels: string[] | undefined): void {
  const have = lower(labels);
  if (policy.labels?.length) c.push(cond("labels", `has a label of: ${policy.labels.join(", ")}`, labels?.join(", ") || "none", lower(policy.labels).some((l) => have.includes(l))));
  if (policy.excludeLabels?.length) c.push(cond("excludeLabels", `has none of the labels: ${policy.excludeLabels.join(", ")}`, labels?.join(", ") || "none", !lower(policy.excludeLabels).some((l) => have.includes(l))));
}

/** The pending decision of a work item, when it waits on one. */
export const pendingGate = (f: WorkItemLike): { id: string } | undefined => (f.gates ?? []).find((g) => g.status === "pending");

/** A gate's auto-approve policy on one work item. */
export function evaluateGate(f: WorkItemLike, stage: string, policy: Policy = {}): Evaluation {
  const c: Condition[] = [];
  c.push(cond("waiting", `it waits in ${stage} for a decision`, pendingGate(f) && f.stage === stage ? "waiting" : `in ${f.stage}, nothing pending`, f.stage === stage && !!pendingGate(f)));
  if (policy.noOpenQuestions !== false) {
    const open = (f.questions ?? []).filter((q) => q.answer === undefined || q.answer === "").length;
    c.push(cond("noOpenQuestions", "no question is open", open ? `${open} open` : "none open", open === 0));
  }
  const ranked = (id: string, label: string, limit: string | undefined, have: string | undefined, order: string[]) => {
    if (!limit) return;
    const at = have ? order.indexOf(have) : -1;
    c.push(cond(id, `${label} is at most ${limit}`, have ?? "not recorded by the analysis", at >= 0 && at <= order.indexOf(limit)));
  };
  ranked("maxRisk", "the risk", policy.maxRisk, f.assessment?.risk?.toLowerCase(), RISK_ORDER);
  ranked("maxSize", "the size", policy.maxSize, f.assessment?.size?.toUpperCase(), SIZE_ORDER);
  if (policy.maxRepos !== undefined) c.push(cond("maxRepos", `at most ${policy.maxRepos} repositories are touched`, (f.repos ?? []).length, (f.repos ?? []).length <= policy.maxRepos));
  labelConditions(c, policy, f.labels);
  return { pass: c.every((x) => x.ok), conditions: c };
}

/**
 * The result a sign-off stands on: the last release test run (`testRuns`), as it is — one that is still running
 * is "running", not the result of an earlier one. The test report of the rounds before the pull request
 * (`testReport`) is a different test and never stands in for it.
 */
export function lastTestResult(f: WorkItemLike): string | undefined {
  return (f.testRuns ?? []).at(-1)?.result;
}

/** A sign-off's policy on one work item: its last release test passed. */
export function evaluateSignoff(f: WorkItemLike, stage: string, policy: Policy = {}): Evaluation {
  const c: Condition[] = [];
  c.push(cond("waiting", `it waits in ${stage} for a sign-off`, pendingGate(f) && f.stage === stage ? "waiting" : `in ${f.stage}, nothing pending`, f.stage === stage && !!pendingGate(f)));
  const result = lastTestResult(f);
  c.push(cond("verdict", "the last release test passed", result === "running" ? "a release test is still running" : (result ?? "no release test was run"), result === "pass"));
  labelConditions(c, policy, f.labels);
  return { pass: c.every((x) => x.ok), conditions: c };
}

/** The claim policy on one backlog candidate. `inProgress` = work items the lifecycle is working now. */
export function evaluateClaim(f: WorkItemLike & { dismissed?: boolean }, policy: Policy = {}, inProgress = 0): Evaluation {
  const c: Condition[] = [];
  c.push(cond("candidate", "it is an unclaimed backlog candidate", f.dismissed ? "dismissed" : f.stage, f.stage === "candidate" && !f.dismissed));
  labelConditions(c, policy, f.labels);
  if (policy.teams?.length) c.push(cond("teams", `its team is one of: ${policy.teams.join(", ")}`, f.team ?? "none", !!f.team && lower(policy.teams).includes(f.team.toLowerCase())));
  if (policy.maxPriority !== undefined) c.push(cond("maxPriority", `its priority is ${policy.maxPriority} or more urgent`, f.priority ?? "none", typeof f.priority === "number" && f.priority >= 1 && f.priority <= policy.maxPriority));
  if (policy.maxEstimate !== undefined) c.push(cond("maxEstimate", `its estimate is at most ${policy.maxEstimate}`, typeof f.estimate === "number" ? f.estimate : "unknown: the tracker gave no estimate", typeof f.estimate === "number" && f.estimate <= policy.maxEstimate));
  if (policy.maxInProgress !== undefined) c.push(cond("maxInProgress", `fewer than ${policy.maxInProgress} work items are in progress`, inProgress, inProgress < policy.maxInProgress));
  return { pass: c.every((x) => x.ok), conditions: c };
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/** What the runtime remembers of a rule (`.swarm/automation/state.json`). */
export interface RuleState {
  /** ISO times it started or decided something, the last 24 hours. */
  fires: string[];
  /** Failures in a row. */
  failures: number;
  /** Set when it paused itself (or was paused by hand). */
  pausedAt?: string;
  pauseReason?: string;
  lastFiredAt?: string;
  /** The last time it was due and did nothing, and why. */
  lastSkip?: { at: string; reason: string; count: number };
  /** After-rules with `items`: the items seen so far, with their version. */
  seen?: Record<string, string>;
}

export const emptyRuleState = (): RuleState => ({ fires: [], failures: 0 });

export interface GuardInput {
  now: Date;
  state: RuleState;
  /** What the runs this rule started have cost since midnight (USD). */
  spentTodayUsd: number;
  /** Whether a run started under the rule's single-flight key is going. */
  busy: boolean;
}

/** Whether a rule's guards let it act now. The first guard that says no is the reason. */
export function checkGuards(g: Guards | undefined, i: GuardInput): { ok: boolean; reason?: string } {
  if (!g) return { ok: true };
  const t = i.now.getTime();
  const since = (ms: number) => i.state.fires.filter((f) => t - Date.parse(f) < ms).length;
  if (g.quietHours && inHours(g.quietHours, clockIn(i.now, g.quietHours.timezone).minutes)) return { ok: false, reason: `quiet hours (${g.quietHours.from}–${g.quietHours.to})` };
  if (g.maxPerHour !== undefined && since(36e5) >= g.maxPerHour) return { ok: false, reason: `rate limit: ${g.maxPerHour} an hour reached` };
  if (g.maxPerDay !== undefined && since(864e5) >= g.maxPerDay) return { ok: false, reason: `rate limit: ${g.maxPerDay} a day reached` };
  if (g.dailyBudgetUsd !== undefined && i.spentTodayUsd >= g.dailyBudgetUsd) return { ok: false, reason: `daily budget of $${g.dailyBudgetUsd} reached ($${i.spentTodayUsd.toFixed(2)} spent)` };
  if (g.singleFlight && i.busy) return { ok: false, reason: `one at a time: a run under '${g.singleFlight}' is still going` };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Events from the work items
// ---------------------------------------------------------------------------

export interface EngineEvent {
  event: EventName;
  item: ItemRef;
  /** What happened, in words (the record of a start shows it). */
  detail?: string;
}

interface FeatureLike {
  key: string;
  stage: string;
  title?: string;
  labels?: string[];
  repos?: string[];
  team?: string;
  project?: string;
  priority?: number;
  assignee?: string;
  trackerStatusCategory?: string;
  dismissed?: boolean;
  questions?: Array<{ id: string; answer?: string }>;
  gates?: Array<{ id: string; status: string }>;
  work?: Array<{ repo: string; prStatus?: string; prUrl?: string }>;
}

export function featureFacts(f: FeatureLike): Record<string, unknown> {
  return { stage: f.stage, labels: f.labels ?? [], repos: f.repos ?? [], team: f.team, project: f.project, priority: f.priority, author: f.assignee, statusCategory: f.trackerStatusCategory };
}

/**
 * What changed between two readings of the work items, as events. A work
 * item seen for the first time raises only what its arrival means (a new
 * candidate, the stage it is in): `prev` undefined = the first reading of
 * all, which raises nothing (a restart does not replay the past).
 */
export function featureEvents(prev: ReadonlyMap<string, FeatureLike> | undefined, next: readonly FeatureLike[]): EngineEvent[] {
  if (!prev) return [];
  const out: EngineEvent[] = [];
  for (const f of next) {
    const was = prev.get(f.key);
    const item: ItemRef = { kind: "work-item", key: f.key, facts: featureFacts(f) };
    if (!was || was.stage !== f.stage) {
      if (f.stage === "candidate") {
        if (!f.dismissed) out.push({ event: "backlog.candidate", item, detail: `${f.key} is a new backlog candidate` });
      } else out.push({ event: "item.stage", item, detail: `${f.key} entered ${f.stage}` });
    }
    if (!was) continue;
    const answered = (q: { answer?: string }) => q.answer !== undefined && q.answer !== "";
    for (const q of f.questions ?? []) {
      const before = (was.questions ?? []).find((x) => x.id === q.id);
      if (answered(q) && before && !answered(before)) out.push({ event: "question.answered", item, detail: `question ${q.id} of ${f.key} was answered` });
    }
    for (const g of f.gates ?? []) {
      const before = (was.gates ?? []).find((x) => x.id === g.id);
      if (g.status !== "pending" && before?.status === "pending") out.push({ event: "gate.decided", item: { ...item, facts: { ...item.facts, decision: g.status } }, detail: `gate ${g.id} of ${f.key} was ${g.status}` });
    }
    for (const w of f.work ?? []) {
      const before = (was.work ?? []).find((x) => x.repo === w.repo);
      if (!before || before.prStatus === w.prStatus) continue;
      const prItem: ItemRef = { ...item, facts: { ...item.facts, repo: w.repo, prUrl: w.prUrl } };
      if (w.prStatus === "merged") out.push({ event: "pr.merged", item: prItem, detail: `the pull request of ${f.key} in ${w.repo} was merged` });
      if (w.prStatus === "approved") out.push({ event: "pr.approved", item: prItem, detail: `the pull request of ${f.key} in ${w.repo} was approved` });
      if (w.prStatus === "changes_requested") out.push({ event: "pr.changes_requested", item: prItem, detail: `changes were requested on the pull request of ${f.key} in ${w.repo}` });
    }
  }
  return out;
}

/** Which of `items` an after-rule with `items` has not handled yet: new ones, or new and changed ones. Updates `seen`. The first call (no `seen`) only records what is there. */
export function freshItems(mode: "new" | "changed" | "all", items: readonly ItemRef[], state: RuleState): ItemRef[] {
  const version = (i: ItemRef) => String(i.facts?.version ?? "");
  if (mode === "all") {
    state.seen = Object.fromEntries(items.filter((i) => i.key).map((i) => [i.key as string, version(i)]));
    return [...items];
  }
  const first = state.seen === undefined;
  const seen = state.seen ?? {};
  const fresh = first ? [] : items.filter((i) => i.key && (!Object.prototype.hasOwnProperty.call(seen, i.key) || (mode === "changed" && seen[i.key] !== version(i))));
  state.seen = Object.fromEntries(items.filter((i) => i.key).map((i) => [i.key as string, version(i)]));
  return fresh;
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

export const HOOK_SIGNATURE_HEADER = "x-swarm-signature";
export const HOOK_TIMESTAMP_HEADER = "x-swarm-timestamp";
export const HOOK_DELIVERY_HEADER = "x-swarm-delivery";
/** How far a webhook's timestamp may be from now. */
export const HOOK_TOLERANCE_MS = 5 * 60_000;
/** Calls one hook accepts in a minute. */
export const HOOK_RATE_PER_MINUTE = 30;

/** The signature a sender computes: `sha256=<hex of HMAC-SHA256(secret, "<timestamp>.<body>")>`. */
export function hookSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export interface HookRequest {
  headers: Record<string, string | string[] | undefined>;
  /** The body exactly as it was sent. */
  rawBody: string;
  now: number;
}

/**
 * Verify one webhook call. `seen` holds the deliveries of the tolerance
 * window (id → time): a second call with the same delivery id — or, without
 * one, the same signature — is a replay.
 */
export function verifyHook(hook: Pick<Hook, "auth">, secret: string, req: HookRequest, seen: Map<string, number>): { ok: true; delivery: string } | { ok: false; status: 400 | 401 | 409; error: string } {
  const header = (name: string): string => {
    const v = req.headers[name];
    return (Array.isArray(v) ? v[0] : v) ?? "";
  };
  if (!secret) return { ok: false, status: 401, error: "the webhook's secret cannot be read on this machine" };
  for (const [id, at] of seen) if (req.now - at > 2 * HOOK_TOLERANCE_MS) seen.delete(id);
  const timestamp = header(HOOK_TIMESTAMP_HEADER);
  let delivery = header(HOOK_DELIVERY_HEADER);
  // Who is calling comes first: every answer but 401 is given only to a caller that holds the secret.
  if (hook.auth === "hmac") {
    const signature = header(HOOK_SIGNATURE_HEADER);
    if (!signature || !safeEqual(signature, hookSignature(secret, timestamp, req.rawBody))) return { ok: false, status: 401, error: "the signature does not match" };
    delivery ||= signature;
  } else {
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(header("authorization"))?.[1] ?? "";
    if (!bearer || !safeEqual(bearer, secret)) return { ok: false, status: 401, error: "the bearer token does not match" };
  }
  const seconds = Number(timestamp);
  if (!timestamp || !Number.isFinite(seconds)) return { ok: false, status: 400, error: `send ${HOOK_TIMESTAMP_HEADER}: the time of the call in seconds since 1970` };
  if (Math.abs(req.now - seconds * 1000) > HOOK_TOLERANCE_MS) return { ok: false, status: 401, error: "the call's timestamp is too far from now" };
  if (!delivery) return { ok: false, status: 400, error: `send ${HOOK_DELIVERY_HEADER}: an id that is different for every call` };
  if (delivery.length > 200) return { ok: false, status: 400, error: "the delivery id is too long" };
  // Remembered by its digest: the memory is written to disk (a replay is refused after a restart too), and a signature is not kept there as it was sent.
  const mark = createHash("sha256").update(delivery).digest("hex").slice(0, 32);
  if (seen.has(mark)) return { ok: false, status: 409, error: "this call was already received" };
  seen.set(mark, req.now);
  return { ok: true, delivery: mark };
}

/** The value at a dotted path of a JSON body ("pull_request.number"). */
export function payloadValue(body: unknown, at: string | undefined): string | undefined {
  if (!at) return undefined;
  let v: unknown = body;
  for (const k of at.split(".")) v = isObject(v) && Object.prototype.hasOwnProperty.call(v, k) ? v[k] : undefined;
  return typeof v === "string" || typeof v === "number" ? String(v).slice(0, 200) : undefined;
}

/** An item key as trackers and this swarm write them (PROJ-12, LOCAL-3, owner/name#45): no spaces, quotes or shell characters. */
export const ITEM_KEY_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.#/-]{0,99}$/;
/** owner/name of a repository. */
export const REPO_SHAPE = /^[\w.-]+\/[\w.-]+$/;

/** What a webhook's body names, by the hook's field map. */
export function hookItem(hook: Pick<Hook, "map">, body: unknown): ItemRef {
  // What a sender's payload names ends up in an agent's prompt: only the shape of a key or of owner/name is taken,
  // never free text (a title, a branch name with spaces, a sentence).
  const shaped = (v: string | undefined, shape: RegExp) => (v !== undefined && shape.test(v) ? v : undefined);
  const key = shaped(payloadValue(body, hook.map?.key), ITEM_KEY_SHAPE);
  const repo = shaped(payloadValue(body, hook.map?.repo), REPO_SHAPE);
  const pr = payloadValue(body, hook.map?.pr);
  if (repo && pr && /^\d+$/.test(pr)) return { kind: "pull-request", key: `${repo}#${pr}`, facts: { repo, ...(key ? { issueKey: key } : {}) } };
  if (key) return { kind: "work-item", key, facts: repo ? { repo } : {} };
  return { kind: "none", facts: repo ? { repo } : {} };
}

/** A sliding one-minute window per key. Returns whether this call is within the limit, and records it. */
export function rateLimited(calls: Map<string, number[]>, key: string, now: number, perMinute = HOOK_RATE_PER_MINUTE): boolean {
  const recent = (calls.get(key) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= perMinute) {
    calls.set(key, recent);
    return true;
  }
  recent.push(now);
  calls.set(key, recent);
  return false;
}

// ---------------------------------------------------------------------------
// Slack
// ---------------------------------------------------------------------------

export interface SlackMessage {
  /** The member who wrote it. */
  user: string;
  /** "dm" for a direct message, else the channel id. */
  channel: string;
  text: string;
  /** True when it is the argument of the bot's slash command. */
  command?: boolean;
}

/** Whether a Slack trigger matches a message, and what the message names (the first capture group of the pattern, or the word after the command). */
export function matchSlack(t: Extract<Trigger, { kind: "slack" }>, m: SlackMessage): { match: boolean; arg?: string } {
  const text = m.text.trim();
  if (t.channel && t.channel !== m.channel) return { match: false };
  if (t.command) {
    const [word, ...rest] = text.split(/\s+/);
    if (word?.toLowerCase() !== t.command.toLowerCase()) return { match: false };
    return { match: true, ...(rest.length ? { arg: rest.join(" ") } : {}) };
  }
  if (!t.pattern) return { match: false };
  let re: RegExp;
  try {
    re = new RegExp(t.pattern, "i");
  } catch {
    return { match: false };
  }
  const hit = re.exec(text);
  return hit ? { match: true, ...(hit[1] ? { arg: hit[1] } : {}) } : { match: false };
}

/** What a Slack trigger needs from the app's manifest beyond what the bot has, and whether it is there. */
export function slackScopeNeeded(t: Extract<Trigger, { kind: "slack" }>, scopes: readonly string[] | undefined): string | undefined {
  if (t.command) return undefined; // the slash command needs no scope beyond `commands`
  const need = !t.channel || t.channel === "dm" ? ["im:history"] : ["channels:history", "groups:history"];
  if (!scopes) return `whether the bot may read messages is not known yet (it reports its scopes when it connects) — it needs ${need.join(" or ")}`;
  return need.some((s) => scopes.includes(s)) ? undefined : `the bot cannot read ${!t.channel || t.channel === "dm" ? "direct messages" : "channel messages"}: add the scope ${need.join(" or ")} and the matching message event to the app's manifest (slack/README.md), then reinstall the app`;
}

// ---------------------------------------------------------------------------
// The record of what automation did
// ---------------------------------------------------------------------------

/** Who or what started a run (runs.ts `RunRecord.startedBy`). */
export interface StartedBy {
  kind: "person" | "tick" | "stage" | "schedule" | "after" | "event" | "webhook" | "slack" | "decision" | "recovery";
  /** The rule that started it. */
  rule?: string;
  /** "after review-requests-sync", "pr.checks_failed", the hook's id, … */
  detail?: string;
}

export function startedByWords(s: StartedBy | undefined): string {
  if (!s) return "a person";
  const rule = s.rule ? ` (rule ${s.rule})` : "";
  switch (s.kind) {
    case "person":
      return "a person";
    case "tick":
      return `the tick${rule}`;
    case "stage":
      return "the tick, for its stage";
    case "schedule":
      return `its schedule${rule}`;
    case "after":
      return `${s.detail ?? "another run"}${rule}`;
    case "event":
      return `the event ${s.detail ?? ""}${rule}`.replace("  ", " ");
    case "webhook":
      return `the webhook ${s.detail ?? ""}${rule}`.replace("  ", " ");
    case "slack":
      return `a Slack message${rule}`;
    case "decision":
      return `an automatic decision${rule}`;
    case "recovery":
      return `recovery${rule}`;
  }
}

/** One thing automation did, or decided not to do (`.swarm/automation/log.jsonl`). */
export interface AutomationRecord {
  id: string;
  at: string;
  rule: string;
  target: string;
  /** started: a run was started; decided: a decision was made and carried out; dry-run: it would have been; asked: left to the person as an Inbox item; skipped: the trigger fired but nothing was done; failed: starting or deciding threw. A decision that was taken back stays "decided", with `undo.doneAt`. */
  outcome: "started" | "decided" | "dry-run" | "asked" | "skipped" | "failed";
  /** What fired it. */
  by: StartedBy;
  item?: { kind: ItemKind; key?: string };
  /** What it did or would do, in words. */
  what: string;
  /** Why nothing was done (skipped, failed). */
  reason?: string;
  /** The conditions it evaluated, with their values. */
  facts?: Condition[];
  /** The run it started. */
  runId?: string;
  /** Whether the action can be taken back, and whether it was. */
  undo?: { possible: boolean; note?: string; doneAt?: string };
  /** Set when the person settled an "asked" record. */
  settled?: { at: string; how: "run" | "dismissed" };
}
