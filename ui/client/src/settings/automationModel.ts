/**
 * Automation as the client reads it (GET /api/automation, mirror of
 * ui/server/automation-routes.ts) and the logic of its picture: which
 * nodes the "Automations" lane has, in which group, in which order, and
 * what a form sends for a rule. Pure — the components are in Automation.tsx.
 */
import type { DecisionPoint, Guards, Policy, Rule, Startable, Trigger, TriggerKind } from "../../../../engine/automation";

export type { DecisionPoint, Guards, Policy, Rule, Startable, Trigger, TriggerKind };

export interface RuleView extends Rule {
  id: string;
  does: "start" | "decide";
  source: "default" | "config";
  problems: string[];
  /** A few words for the node: "every 10m", "after Review requests sync", "manual", "off", "policy", "person". */
  badge: string;
  /** The trigger or the policy as a sentence. */
  words: string;
  guardWords: string[];
  /** What it does outside the swarm without a person, when it does. */
  outwardStatement?: string;
  warning?: string;
  state: { failures: number; pausedAt?: string; pauseReason?: string; lastFiredAt?: string; lastSkip?: { at: string; reason: string; count: number } };
}

export interface HookView {
  id: string;
  auth: "hmac" | "bearer";
  map: { key?: string; repo?: string; pr?: string };
  url: string;
  usedBy: string[];
}

export interface AutomationView {
  ok: true;
  paused: boolean;
  schedule: { every: string; days: string[]; timezone?: string };
  keepDone: string;
  failuresToPause: number;
  kinds: Array<{ id: TriggerKind; text: string }>;
  events: Array<{ id: string; text: string }>;
  days: string[];
  startables: Array<Startable & { moduleTitle?: string; startable: boolean }>;
  decisions: Array<DecisionPoint & { moduleTitle?: string }>;
  rules: RuleView[];
  hooks: HookView[];
  hookHeaders: { signature: string; timestamp: string; delivery: string };
  slack: { scopes: string[] | null };
}

export interface AutomationRecord {
  id: string;
  at: string;
  rule: string;
  target: string;
  outcome: "started" | "decided" | "dry-run" | "skipped" | "failed" | "asked";
  by: StartedBy;
  item?: { kind: string; key?: string };
  what: string;
  reason?: string;
  runId?: string;
  facts?: Condition[];
  undo?: { possible: boolean; note?: string; doneAt?: string };
  settled?: { at: string; how: string };
}

export interface Condition {
  id: string;
  label: string;
  value: string | number | boolean;
  ok: boolean;
}

export interface StartedBy {
  kind: "person" | "tick" | "stage" | "schedule" | "after" | "event" | "webhook" | "slack" | "decision" | "recovery";
  rule?: string;
  detail?: string;
}

export interface Explanation {
  ok: true;
  what: string;
  ready: boolean;
  reasons: string[];
  conditions: Condition[];
  items?: Array<{ key?: string; pass: boolean; what: string; conditions: Condition[]; already?: string }>;
  nextDueAt?: string;
  lastRecords: AutomationRecord[];
}

/** What started a run, in a few words (the Runs list, the run page). */
export function startedByWords(by: StartedBy | undefined): string {
  if (!by) return "";
  const rule = by.rule ? ` · rule ${by.rule}` : "";
  switch (by.kind) {
    case "person":
      return by.rule ? `You (asked first by rule ${by.rule})` : "You";
    case "tick":
      return "The lifecycle tick";
    case "stage":
      return `The lifecycle tick, for its stage${rule}`;
    case "schedule":
      return `Schedule${rule}`;
    case "after":
      return `${by.detail ? by.detail.replace(/^after /, "After ") : "After another run"}${rule}`;
    case "event":
      return `Event ${by.detail ?? ""}${rule}`.replace("  ", " ");
    case "webhook":
      return `Webhook ${by.detail ?? ""}${rule}`.replace("  ", " ");
    case "slack":
      return `Slack (${by.detail ?? "message"})${rule}`;
    case "decision":
      return `Automatic decision${rule}`;
    case "recovery":
      return "Recovery of an interrupted run";
  }
}

// ---------------------------------------------------------------------------
// The lane
// ---------------------------------------------------------------------------

export interface LaneNode {
  /** The startable's or decision point's id. */
  id: string;
  kind: "start" | "decision";
  title: string;
  /** "agent" | "job" | "decision". */
  kicker: string;
  /** The rule to open; absent when nothing is in effect for it (a decision no rule names yet opens a new rule of its id). */
  rule?: RuleView;
  badge: string;
  words: string;
  /** Nothing automatic is in effect: manual, off, or decided by a person. */
  quiet: boolean;
  /** It acts outside the swarm without a person. */
  outward: boolean;
  paused: boolean;
  problem?: string;
}

export interface LaneRow {
  /** Set when the row continues from a node drawn elsewhere: that node's title, and its id. */
  from?: string;
  fromId?: string;
  nodes: LaneNode[];
  /** Set when the row ends in a node drawn elsewhere: that node's title, and its id. */
  to?: string;
  toId?: string;
}

export interface LaneGroup {
  id: string;
  title: string;
  rows: LaneRow[];
}

const CORE = "core";

/** The rule in effect for a startable or a decision point. */
export function ruleOf(view: Pick<AutomationView, "rules">, target: string): RuleView | undefined {
  return view.rules.find((r) => r.target === target && r.id === target) ?? view.rules.find((r) => r.target === target);
}

/** The other rules that start `target` (a further default trigger of it, or one the person added): each can be switched by itself. */
export function alsoRules(view: Pick<AutomationView, "rules">, target: string): RuleView[] {
  const main = ruleOf(view, target);
  return view.rules.filter((r) => r.does === "start" && r.target === target && r.id !== main?.id);
}

/** A rule of the view as it is sent back (without what the server adds for display). */
export function sendable(rule: RuleView, change: Partial<Rule> = {}): Rule {
  return ruleToSend({ enabled: rule.enabled, target: rule.target, ...(rule.trigger ? { trigger: rule.trigger } : {}), ...(rule.policy ? { policy: rule.policy } : {}), ...(rule.guards ? { guards: rule.guards } : {}), ...(rule.dryRun ? { dryRun: true } : {}), ...(rule.ask ? { ask: true } : {}), ...change });
}

/** Whether a startable is a stage agent: it is drawn in the lifecycle, on its stages. */
const isStageAgent = (s: Startable): boolean => s.default.kind === "stage";
/** Gates and sign-offs are drawn in the lifecycle, on their stage. */
const isStageDecision = (d: DecisionPoint): boolean => d.id.startsWith("gate:") || d.id.startsWith("signoff:");

function startNode(s: AutomationView["startables"][number], rule: RuleView | undefined): LaneNode {
  const automatic = !!rule && rule.enabled && rule.trigger?.kind !== "manual";
  return {
    id: s.id,
    kind: "start",
    title: s.title,
    kicker: s.kind,
    ...(rule ? { rule } : {}),
    badge: rule?.badge ?? "manual",
    words: rule?.words ?? "Started by a person",
    quiet: !automatic,
    outward: automatic && !!rule?.outwardStatement,
    paused: !!rule?.state.pausedAt,
    ...(rule?.problems.length ? { problem: rule.problems[0] } : rule?.warning ? { problem: rule.warning } : {}),
  };
}

function decisionNode(d: AutomationView["decisions"][number], rule: RuleView | undefined): LaneNode {
  const on = !!rule && rule.enabled;
  return {
    id: d.id,
    kind: "decision",
    title: d.title,
    kicker: "decision",
    ...(rule ? { rule } : {}),
    badge: rule?.badge ?? "person",
    words: on ? (rule?.words ?? "") : "Decided by a person",
    quiet: !on,
    outward: on && !rule?.dryRun && d.outward,
    paused: !!rule?.state.pausedAt,
    ...(rule?.problems.length ? { problem: rule.problems[0] } : {}),
  };
}

/**
 * The "Automations" lane: every agent and job that is not a lifecycle stage
 * and every decision that is not a gate or a sign-off, grouped by module,
 * each group as rows that read left to right from what starts a chain to
 * what it ends in. A node is drawn once; where a chain reaches a node that
 * is drawn elsewhere (another group, or an earlier row) the row says so.
 */
export function laneGroups(view: AutomationView): LaneGroup[] {
  const starts = view.startables.filter((s) => !isStageAgent(s));
  const decisions = view.decisions.filter((d) => !isStageDecision(d));
  const nodes = new Map<string, LaneNode>();
  const moduleOf = new Map<string, { id: string; title: string }>();
  for (const s of starts) {
    nodes.set(s.id, startNode(s, ruleOf(view, s.id)));
    moduleOf.set(s.id, { id: s.module ?? CORE, title: s.moduleTitle ?? (s.module ? s.module : "Lifecycle") });
  }
  for (const d of decisions) {
    nodes.set(d.id, decisionNode(d, ruleOf(view, d.id)));
    moduleOf.set(d.id, { id: d.module ?? CORE, title: d.moduleTitle ?? (d.module ? d.module : "Lifecycle") });
  }
  // The arrows: A → B when B runs after A; A → D when D decides on A's result; D → P when D starts P.
  const children = new Map<string, string[]>();
  const parents = new Map<string, string[]>();
  const edge = (a: string, b: string) => {
    if (!nodes.has(a) || !nodes.has(b) || a === b) return;
    if (!(children.get(a) ?? []).includes(b)) children.set(a, [...(children.get(a) ?? []), b]);
    if (!(parents.get(b) ?? []).includes(a)) parents.set(b, [...(parents.get(b) ?? []), a]);
  };
  for (const s of starts) {
    const t = nodes.get(s.id)?.rule?.trigger;
    if (t?.kind === "after") for (const of of t.of) edge(of, s.id);
  }
  for (const d of decisions) {
    for (const a of d.after) edge(a, d.id);
    if (d.performs) edge(d.id, d.performs);
  }
  const title = (id: string) => nodes.get(id)?.title ?? id;
  const groups = new Map<string, LaneGroup>();
  const groupOf = (id: string): LaneGroup => {
    const m = moduleOf.get(id) ?? { id: CORE, title: "Lifecycle" };
    let g = groups.get(m.id);
    if (!g) groups.set(m.id, (g = { id: m.id, title: m.title, rows: [] }));
    return g;
  };
  const placed = new Set<string>();
  /** Draw `id` at the end of `row`, then what follows it: the first child on the same row, the others on rows of their own. */
  const place = (id: string, row: LaneRow): void => {
    placed.add(id);
    row.nodes.push(nodes.get(id) as LaneNode);
    const next = (children.get(id) ?? []).filter((c) => !placed.has(c));
    const same = next.filter((c) => moduleOf.get(c)?.id === moduleOf.get(id)?.id);
    const [first, ...rest] = same;
    const elsewhere = [...rest, ...next.filter((c) => !same.includes(c))];
    if (first) place(first, row);
    else {
      // The chain ends in something drawn already (a decision that starts an agent placed earlier).
      const drawn = (children.get(id) ?? []).find((c) => placed.has(c) && !row.nodes.some((n) => n.id === c));
      if (drawn && nodes.get(id)?.kind === "decision") {
        row.to = title(drawn);
        row.toId = drawn;
      }
    }
    for (const c of elsewhere) {
      if (placed.has(c)) continue;
      const r: LaneRow = { from: title(id), fromId: id, nodes: [] };
      groupOf(c).rows.push(r);
      place(c, r);
    }
  };
  // Roots first, in the catalog's order: what nothing leads to. The core's group comes first.
  groupOf("tick");
  const order = [...starts.map((s) => s.id), ...decisions.map((d) => d.id)];
  // What is in effect before what is manual or off: a chain then hangs from the job that really starts it.
  const roots = order.filter((id) => !(parents.get(id) ?? []).length);
  for (const id of [...roots.filter((r) => !nodes.get(r)?.quiet), ...roots.filter((r) => nodes.get(r)?.quiet)]) {
    if (placed.has(id)) continue;
    const row: LaneRow = { nodes: [] };
    groupOf(id).rows.push(row);
    place(id, row);
  }
  // What is left is on a cycle only (nothing outside leads to it).
  for (const id of order) {
    if (placed.has(id)) continue;
    const row: LaneRow = { nodes: [] };
    groupOf(id).rows.push(row);
    place(id, row);
  }
  return [...groups.values()].filter((g) => g.rows.length > 0);
}

// ---------------------------------------------------------------------------
// The lifecycle's badges
// ---------------------------------------------------------------------------

export interface StageMark {
  /** The rule a click opens (`stage:<id>`, `gate:<id>`, `signoff:<id>`). */
  ruleId: string;
  badge: string;
  words: string;
  /** A policy decides, or the tick starts the agent. */
  automatic: boolean;
  outward: boolean;
}

/** What a stage node of the lifecycle shows about automation: how its agent is started, or who decides. */
export function stageMark(view: AutomationView | null, stage: { id: string; kind: string; waits?: string; agent?: string }): StageMark | undefined {
  if (!view) return undefined;
  if (stage.waits === "gate" || stage.waits === "signoff") {
    const id = `${stage.waits}:${stage.id}`;
    const point = view.decisions.find((d) => d.id === id);
    if (!point) return undefined;
    const rule = ruleOf(view, id);
    const on = !!rule?.enabled;
    return { ruleId: id, badge: on ? (rule?.dryRun ? "policy · dry run" : "policy") : "person", words: on ? (rule?.words ?? "") : "Decided by a person", automatic: on, outward: false };
  }
  if (stage.waits === "question") return { ruleId: "", badge: "person", words: "Answered by a person: an answer is knowledge only you have", automatic: false, outward: false };
  if (stage.kind === "agent" && stage.agent) {
    const rule = ruleOf(view, `stage:${stage.id}`);
    const manual = !!rule && (!rule.enabled || rule.trigger?.kind === "manual");
    return { ruleId: `stage:${stage.id}`, badge: manual ? "manual" : "tick", words: manual ? "Started by a person (the tick leaves this stage alone)" : "Started by the lifecycle tick for each item in this stage", automatic: !manual, outward: false };
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

/** The trigger kinds a target can have. */
export function supportedKinds(view: AutomationView, target: string): TriggerKind[] {
  if (target.startsWith("stage:")) return ["stage", "manual"];
  return view.startables.find((s) => s.id === target)?.supports ?? ["manual"];
}

/** A trigger of another kind, with the fields that kind needs and nothing of the old one. */
export function triggerOfKind(kind: TriggerKind, view: AutomationView, target: string): Trigger {
  switch (kind) {
    case "schedule":
      return { kind };
    case "after": {
      // The likeliest thing to run after: a job of the same module that runs by itself (the sync of the reviewer's module), else the tick.
      const me = view.startables.find((s) => s.id === target);
      const candidates = view.startables.filter((s) => s.id !== target && s.default.kind !== "stage" && s.default.kind !== "manual");
      const of = (candidates.find((s) => s.module === me?.module) ?? candidates[0])?.id ?? "tick";
      // A target that works one item at a time runs once for each item the job newly listed.
      return { kind, of: [of], ...(me && me.item !== "none" ? { items: "new" as const } : {}) };
    }
    case "event":
      return { kind, event: target === "pr-reviewer" ? "review.requested" : "item.stage" };
    case "webhook":
      return { kind, hook: view.hooks[0]?.id ?? "" };
    case "slack":
      return { kind, pattern: "" };
    default:
      return { kind };
  }
}

const emptyish = (v: unknown): boolean => v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0) || (typeof v === "number" && Number.isNaN(v));

/** An object without its empty fields, recursively; undefined when nothing is left. */
export function pruned<T>(value: T): T | undefined {
  if (Array.isArray(value)) return (value.length ? value : undefined) as T | undefined;
  if (typeof value !== "object" || value === null) return emptyish(value) ? undefined : value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const p = pruned(v);
    if (p !== undefined && !(typeof p === "boolean" && p === false && k !== "enabled")) out[k] = p;
  }
  return (Object.keys(out).length ? out : undefined) as T | undefined;
}

/** The rule a form holds, as it is sent: empty fields left out, the kind kept. */
export function ruleToSend(draft: Rule): Rule {
  const trigger = draft.trigger ? ({ ...(pruned(draft.trigger) ?? {}), kind: draft.trigger.kind } as Trigger) : undefined;
  const policy = draft.policy ? (pruned(draft.policy) ?? {}) : undefined;
  const guards = pruned(draft.guards ?? {});
  return {
    enabled: draft.enabled,
    target: draft.target,
    ...(trigger ? { trigger } : {}),
    ...(policy ? { policy } : {}),
    ...(guards ? { guards } : {}),
    ...(draft.dryRun ? { dryRun: true } : {}),
    ...(draft.ask ? { ask: true } : {}),
  };
}

/** The draft a panel starts from: the rule in effect, or a new one for a decision nothing names yet. */
export function draftOf(view: AutomationView, target: string): Rule {
  const rule = ruleOf(view, target);
  if (rule) {
    return {
      enabled: rule.enabled,
      target: rule.target,
      ...(rule.trigger ? { trigger: structuredClone(rule.trigger) } : {}),
      ...(rule.policy ? { policy: structuredClone(rule.policy) } : {}),
      ...(rule.guards ? { guards: structuredClone(rule.guards) } : {}),
      ...(rule.dryRun ? { dryRun: true } : {}),
      ...(rule.ask ? { ask: true } : {}),
    };
  }
  if (view.decisions.some((d) => d.id === target)) return { enabled: false, target, policy: {} };
  if (target.startsWith("stage:")) return { enabled: true, target, trigger: { kind: "stage" } };
  const s = view.startables.find((x) => x.id === target);
  return { enabled: s?.defaultEnabled ?? false, target, trigger: s?.default ?? { kind: "manual" } };
}

/** What a policy field is called and how it is edited. */
export const POLICY_FIELDS: Record<string, { label: string; hint?: string; input: "list" | "number" | "bool" | "select"; options?: Array<{ value: string; label: string }> }> = {
  post: {
    label: "What is posted",
    input: "select",
    options: [
      { value: "approve", label: "An approval, without comments" },
      { value: "approve-with-comments", label: "An approval, with the draft's minor comments" },
    ],
  },
  verdicts: {
    label: "The reviewer's own verdicts that may be posted as an approval",
    hint: 'approve, comment. Empty = approve only: a draft whose reviewer did not approve (verdict "comment") is left for you.',
    input: "list",
  },
  blockingSeverities: { label: "Severities that leave the draft for you", hint: "A finding of one of these and nothing is posted. Empty = blocker, major.", input: "list" },
  allowRequestChanges: { label: 'Also post "request changes" when that is the draft\'s verdict', input: "bool" },
  authors: { label: "Only from these authors", hint: "Logins, comma-separated. Empty = anyone.", input: "list" },
  repos: { label: "Only in these repositories", hint: "owner/repo or a project name. Empty = any.", input: "list" },
  maxChangedLines: { label: "At most this many changed lines", hint: "Added plus deleted. A pull request whose size is not known is left for you.", input: "number" },
  maxEstimate: { label: "Estimate at most", hint: "The tracker's estimate (points). An item without one is left for you.", input: "number" },
  requestedFrom: { label: "Asked of", hint: "me, team. Empty = both.", input: "list" },
  labels: { label: "Only with one of these labels", input: "list" },
  excludeLabels: { label: "Never with one of these labels", input: "list" },
  noOpenQuestions: { label: "Only when no question is open", input: "bool" },
  maxRisk: {
    label: "Risk at most",
    hint: "Read from the analysis (assessment.risk, which the analyst records). Not recorded = left to you.",
    input: "select",
    options: [
      { value: "low", label: "Low" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "High" },
    ],
  },
  maxSize: {
    label: "Size at most",
    hint: "Read from the analysis (assessment.size, which the analyst records). Not recorded = left to you.",
    input: "select",
    options: ["S", "M", "L", "XL"].map((v) => ({ value: v, label: v })),
  },
  maxRepos: { label: "At most this many repositories", input: "number" },
  maxInProgress: { label: "Only while fewer than this many items are in progress", input: "number" },
  maxPriority: { label: "Lowest urgency taken", hint: "1 = urgent only … 4 = down to low.", input: "number" },
  teams: { label: "Only from these teams", input: "list" },
  minMinutesBetween: { label: "Minutes between two automatic actions on one pull request", input: "number" },
};
