/**
 * The inbox: everything that waits on the person, in one list.
 *
 *   question    an agent asked something before it can go on
 *   gate        an approval before a stage is entered
 *   signoff     a tested work item waiting to be signed off
 *   failed      a work item whose run failed (or whose recovery gave up): retry, park or close
 *   blocked     a work item that cannot go on (blocked, held for a capability, or in a stage the workflow no longer has)
 *   connector   an enabled connector that cannot work (a secret or a variable it needs is not there)
 *   automation  an automation rule that asks first before it starts something, or one that paused itself after failing in a row
 *
 * `buildInbox` is pure: features, runs and connectors in, items out. Each
 * item names the actions that settle it — an intent the engine applies
 * (POST /api/intents), the resume of an interrupted step, or a Settings
 * page — and, where a run raised it, that run and the step that stands for
 * it in the run's trace.
 *
 * `HumanTrace` writes those requests and their answers into the traces of
 * the runs that raised them (`human.request`, `human.response`), so a gate
 * or a question is a node of the run graph, and the decision is there to be
 * read later. What was written is kept in a ledger file next to the traces:
 * a restart writes nothing twice.
 *
 *   GET /api/inbox          the items and their counts
 */
import fs from "node:fs";
import path from "node:path";

import type { Feature, Gate, Question, Stage } from "../../engine/state.ts";
import { LEGACY_TEMPLATE, hasStage, isSignoff, resolveLifecycle, stageOf, templateStages, type Lifecycle } from "../../engine/lifecycle.ts";

/** The lifecycle a caller that names none is given: the built-in one with every stage. The server always passes the configured one. */
const FALLBACK_LIFECYCLE: Lifecycle = resolveLifecycle({ stages: templateStages(LEGACY_TEMPLATE) });
import type { TraceEventBody } from "./trace.ts";

export type InboxKind = "question" | "gate" | "signoff" | "failed" | "blocked" | "connector" | "automation";

/** The fields of a run the inbox reads (runs.ts RunRecord has them all). */
export interface InboxRun {
  id: string;
  kind?: string;
  agent?: string;
  agentName?: string;
  label?: string;
  status: string;
  startedAt: string;
  endedAt?: string;
  endReason?: string;
  target?: { type: string; key?: string };
}

/** The fields of a connector the inbox reads (connectors.ts `describeConnector`). */
export interface InboxConnector {
  id: string;
  enabled: boolean;
  needs?: { secrets?: Array<{ name: string; set: boolean; available: boolean }>; env?: Array<{ name: string; set: boolean }> };
}

export interface InboxAction {
  id: string;
  label: string;
  tone?: "primary" | "danger" | "warn";
  /** What the person can add: an answer (required) or a note (optional). */
  input?: "answer" | "note";
  /** The intent to send (POST /api/intents); the answer or note is added to it. */
  intent?: { kind: string; key: string; gateId?: string; questionId?: string };
  /** Resume the interrupted step of this work item (POST /api/features/:key/recover). */
  recover?: string;
  /** An address inside the app to go to instead. */
  to?: string;
  /** Settle an automation item: start what a rule asked about ("run"), drop it ("dismiss"), or resume a rule that paused itself ("resume"). `id` = the record's, or the rule's. */
  automation?: { op: "run" | "dismiss" | "resume"; id: string };
}

export interface InboxItem {
  /** Stable: `<kind>:<work item>:<id>`; also the id of the step in the run's trace. */
  id: string;
  kind: InboxKind;
  /** The work item, when the item is about one. */
  key?: string;
  title: string;
  /** What is asked, as Markdown. */
  request: string;
  /** What helps to decide. */
  context: {
    stage?: Stage;
    /** Markdown: the analysis, the context of a question, the test summary, the error. */
    detail?: string;
    lastRun?: { id: string; agent: string; label?: string; status: string; endedAt?: string; reason?: string };
  };
  /** ISO: since when it waits. */
  since: string;
  /** Set aside by the person (the work item is in the backlog). */
  parked: boolean;
  /** The run that raised it, and the step that stands for it there. */
  runId?: string;
  node?: string;
  actions: InboxAction[];
}

export const INBOX_ORDER: InboxKind[] = ["failed", "blocked", "connector", "automation", "question", "gate", "signoff"];

const SKIP: ReadonlySet<string> = new Set(["done", "canceled", "candidate"]);
const STEP_KINDS: ReadonlySet<string> = new Set(["step", "directive", "test"]);

/**
 * Text that is not Markdown (an error, a reason, a note an agent or a tool
 * wrote) as a fenced block: it is shown as it is, and nothing in it is read
 * as markup.
 */
export function plain(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  return `${fence}text\n${text.replace(/\s+$/, "")}\n${fence}`;
}

export const gateItemId = (key: string, gateId: string): string => `gate:${key}:${gateId}`;
export const questionItemId = (key: string, questionId: string): string => `question:${key}:${questionId}`;

/** When the work item entered the stage it is in. */
function stageSince(f: Feature): string {
  for (let i = f.history.length - 1; i >= 0; i--) if (f.history[i].to === f.stage) return f.history[i].ts;
  return f.updatedAt;
}

/**
 * The run that brought a work item to where it waits: the one its history
 * names for the move into `stage`, else the latest run that worked on it and
 * had started by then.
 */
export function raisingRun(f: Feature, stage: Stage, runs: InboxRun[]): InboxRun | undefined {
  const known = new Map(runs.map((r) => [r.id, r]));
  for (let i = f.history.length - 1; i >= 0; i--) {
    const h = f.history[i];
    if (h.to !== stage) continue;
    if (h.runId && known.has(h.runId)) return known.get(h.runId);
    const mine = runs.filter((r) => r.target?.key === f.key && STEP_KINDS.has(r.kind ?? "step") && r.startedAt <= h.ts).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return mine[0];
  }
  return undefined;
}

function lastRunOf(f: Feature, runs: InboxRun[]): InboxRun | undefined {
  return runs.filter((r) => r.target?.key === f.key && STEP_KINDS.has(r.kind ?? "step")).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
}

const runContext = (r: InboxRun | undefined): InboxItem["context"]["lastRun"] | undefined =>
  r ? { id: r.id, agent: r.agentName ?? r.agent ?? "agent", ...(r.label ? { label: r.label } : {}), status: r.status, ...(r.endedAt ? { endedAt: r.endedAt } : {}), ...(r.endReason ? { reason: r.endReason } : {}) } : undefined;

function featureItems(f: Feature, runs: InboxRun[], lc: Lifecycle): InboxItem[] {
  const out: InboxItem[] = [];
  const questionStage = lc.question;
  const parked = f.stage === "backlog";
  const since = stageSince(f);
  const last = lastRunOf(f, runs);
  const base = (kind: InboxKind, id: string, request: string, detail: string | undefined, raised: InboxRun | undefined, actions: InboxAction[]): InboxItem => ({
    id,
    kind,
    key: f.key,
    title: f.title,
    request,
    context: { stage: f.stage, ...(detail ? { detail } : {}), ...(runContext(raised ?? last) ? { lastRun: runContext(raised ?? last) } : {}) },
    since,
    parked,
    ...(raised ? { runId: raised.id, node: `human:${id}` } : {}),
    actions,
  });
  const open = `/work/item/${encodeURIComponent(f.key)}`;
  const openAction: InboxAction = { id: "open", label: "Open work item", to: open };

  if (f.stage === "failed") {
    out.push(
      base("failed", `failed:${f.key}`, f.error ? `The run failed:\n\n${plain(f.error)}` : "The run failed.", last?.endReason ? plain(last.endReason) : undefined, undefined, [
        { id: "retry", label: "Retry", tone: "primary", intent: { kind: "retry", key: f.key } },
        { id: "park", label: "Move to backlog", intent: { kind: "park", key: f.key } },
        { id: "close", label: "Close", tone: "danger", input: "note", intent: { kind: "close", key: f.key } },
        openAction,
      ]),
    );
    return out;
  }
  if (f.recovery?.status === "exhausted" && !parked) {
    out.push(
      base("failed", `failed:${f.key}`, `The run was interrupted and ${f.recovery.attempts} of ${f.recovery.maxAttempts} recovery attempts did not finish it.${f.recovery.reason ? `\n\n${plain(f.recovery.reason)}` : ""}`, undefined, undefined, [
        { id: "resume", label: "Resume the step", tone: "primary", recover: f.key },
        { id: "park", label: "Move to backlog", intent: { kind: "park", key: f.key } },
        openAction,
      ]),
    );
  }
  if (f.stage === "blocked") {
    const note = f.error ?? f.history[f.history.length - 1]?.note;
    out.push(
      base("blocked", `blocked:${f.key}`, note ? `Blocked:\n\n${plain(note)}` : "Blocked.", undefined, undefined, [
        { id: "retry", label: "Retry", tone: "primary", intent: { kind: "retry", key: f.key } },
        { id: "park", label: "Move to backlog", intent: { kind: "park", key: f.key } },
        openAction,
      ]),
    );
    return out;
  }
  if (!hasStage(lc, f.stage)) {
    // Left behind by a workflow edit: no agent works it and no gate holds it until the person gives it a stage.
    out.push(
      base("blocked", `blocked:${f.key}`, `${f.key} is in the stage \`${f.stage}\`, which is not in the current workflow, so nothing moves it. Its record is intact. Open it and move it to a stage that exists.`, undefined, undefined, [
        { ...openAction, label: "Open and move", tone: "primary" },
        { id: "workflow", label: "Open Workflow settings", to: "/settings/workflow" },
      ]),
    );
    return out;
  }
  if (f.hold) {
    out.push(
      base("blocked", `blocked:${f.key}`, `\`${f.hold.agent}\` cannot be started.\n\n${plain(f.hold.reason)}`, f.hold.missing.length ? `Missing:\n\n${plain(f.hold.missing.join(", "))}` : undefined, undefined, [
        { id: "settings", label: f.hold.missing.length ? "Open Connectors" : "Open Agents", tone: "primary", to: f.hold.missing.length ? "/settings/connectors" : "/settings/agents" },
        { id: "trigger", label: "Try again", intent: { kind: "trigger", key: f.key } },
        openAction,
      ]),
    );
  }
  const asked = questionStage ? raisingRun(f, questionStage, runs) : undefined;
  for (const q of f.questions) {
    if (q.answer) continue;
    out.push(
      base("question", questionItemId(f.key, q.id), q.text, q.context, asked, [
        { id: "answer", label: "Send answer", tone: "primary", input: "answer", intent: { kind: "answer", key: f.key, questionId: q.id } },
        openAction,
      ]),
    );
  }
  for (const g of f.gates) {
    if (g.status !== "pending") continue;
    const signoff = signoffAt(lc, f.stage);
    const raised = raisingRun(f, f.stage, runs);
    const detail = signoff ? (f.testRuns[f.testRuns.length - 1]?.summary ?? f.testPlan) : f.analysis;
    out.push(
      base(signoff ? "signoff" : "gate", gateItemId(f.key, g.id), gateRequest(f, g, signoff, lc), detail, raised, [
        { id: "approve", label: signoff ? "Sign off" : "Approve", tone: "primary", input: "note", intent: { kind: "approve", key: f.key, gateId: g.id } },
        { id: "reject", label: signoff ? "Send back" : "Reject", tone: "danger", input: "note", intent: { kind: "reject", key: f.key, gateId: g.id } },
        openAction,
      ]),
    );
  }
  return out;
}

/** Whether `stage` is a sign-off (an external wait for the person's sign-off) in this workflow. */
function signoffAt(lc: Lifecycle, stage: string): boolean {
  const def = stageOf(lc, stage);
  return !!def && isSignoff(def);
}

function gateRequest(f: Feature, g: Gate, signoff: boolean, lc: Lifecycle): string {
  // Where a rejection leads: what the gate says, else what the stage it waits in says.
  const back = g.onReject ?? stageOf(lc, f.stage)?.back;
  const rejected = back ? `sends it back to \`${back}\`` : "blocks it";
  return signoff ? `${f.key} was tested. Sign it off to move it to \`${g.stage}\`, or send it back (that ${rejected}).` : `Approve ${f.key} to enter \`${g.stage}\`. Rejecting ${rejected}.`;
}

/** Since when each connector problem has been seen (kept while the process runs; a problem that went away is forgotten). */
const connectorSeen = new Map<string, string>();

function connectorItems(connectors: InboxConnector[], now: string): InboxItem[] {
  const broken = new Set<string>();
  const out: InboxItem[] = [];
  for (const c of connectors) {
    if (!c.enabled) continue;
    const secrets = (c.needs?.secrets ?? []).filter((s) => !s.available).map((s) => s.name);
    const env = (c.needs?.env ?? []).filter((e) => !e.set).map((e) => e.name);
    if (!secrets.length && !env.length) continue;
    broken.add(c.id);
    if (!connectorSeen.has(c.id)) connectorSeen.set(c.id, now);
    const lines = [...secrets.map((s) => `- secret \`${s}\` has no value on this machine`), ...env.map((e) => `- environment variable \`${e}\` is not set`)];
    out.push({
      id: `connector:${c.id}`,
      kind: "connector",
      title: `Connector ${c.id} cannot work`,
      request: `The connector \`${c.id}\` is enabled, but what it needs is not there:\n\n${lines.join("\n")}\n\nAgents that depend on it are not started until it is.`,
      context: {},
      since: connectorSeen.get(c.id) ?? now,
      parked: false,
      actions: [{ id: "settings", label: "Open Connectors", tone: "primary", to: "/settings/connectors" }],
    });
  }
  for (const id of [...connectorSeen.keys()]) if (!broken.has(id)) connectorSeen.delete(id);
  return out;
}

/** Everything that waits on the person: most urgent kind first, then the longest wait first. */
export function buildInbox(features: Feature[], runs: InboxRun[], connectors: InboxConnector[] = [], opts: { now?: number; lifecycle?: Lifecycle } = {}): InboxItem[] {
  const lc = opts.lifecycle ?? FALLBACK_LIFECYCLE;
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const items: InboxItem[] = [];
  for (const f of features) {
    if (SKIP.has(f.stage)) continue;
    items.push(...featureItems(f, runs, lc));
  }
  items.push(...connectorItems(connectors, now));
  const rank = (k: InboxKind) => INBOX_ORDER.indexOf(k);
  return items.sort((a, b) => rank(a.kind) - rank(b.kind) || a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
}

/** What automation raises for the person (ui/server/automation.ts `inbox()`). */
export interface AutomationInbox {
  asked: Array<{ id: string; at: string; rule: string; what: string; item?: { key?: string } }>;
  pausedRules: Array<{ rule: string; at: string; reason: string }>;
}

/** The items of automation: a rule that asks first, a rule that paused itself. */
export function automationItems(a: AutomationInbox, title: (rule: string) => string = (r) => r): InboxItem[] {
  const settings: InboxAction = { id: "workflow", label: "Open the Rule", to: "/settings/workflow" };
  return [
    ...a.pausedRules.map(
      (p): InboxItem => ({
        id: `automation:paused:${p.rule}`,
        kind: "automation",
        title: `The rule “${title(p.rule)}” paused itself`,
        request: `The automation rule \`${p.rule}\` stopped acting: ${p.reason}.\n\nNothing it starts or decides happens until it is resumed. Resume it once the cause is dealt with, or leave it paused and do its work by hand.`,
        context: {},
        since: p.at,
        parked: false,
        actions: [{ id: "resume", label: "Resume the Rule", tone: "primary", automation: { op: "resume", id: p.rule } }, settings],
      }),
    ),
    ...a.asked.map(
      (r): InboxItem => ({
        id: `automation:ask:${r.id}`,
        kind: "automation",
        ...(r.item?.key ? { key: r.item.key } : {}),
        title: `Asks first: ${r.what}`,
        request: `The automation rule \`${r.rule}\` is set to ask before it acts. It wants to ${r.what}.`,
        context: {},
        since: r.at,
        parked: false,
        actions: [
          { id: "run", label: "Do It", tone: "primary", automation: { op: "run", id: r.id } },
          { id: "dismiss", label: "Dismiss", automation: { op: "dismiss", id: r.id } },
          settings,
        ],
      }),
    ),
  ];
}

export interface InboxCounts {
  /** Waiting now (parked items are not counted). */
  total: number;
  parked: number;
  byKind: Partial<Record<InboxKind, number>>;
}

export function inboxCounts(items: InboxItem[]): InboxCounts {
  const byKind: Partial<Record<InboxKind, number>> = {};
  let total = 0;
  let parked = 0;
  for (const i of items) {
    if (i.parked) {
      parked++;
      continue;
    }
    total++;
    byKind[i.kind] = (byKind[i.kind] ?? 0) + 1;
  }
  return { total, parked, byKind };
}

// ---------------------------------------------------------------------------
// Requests and answers in the run trace
// ---------------------------------------------------------------------------

interface LedgerEntry {
  runId: string;
  requestedAt: string;
  respondedAt?: string;
  /** Which time this was asked: a gate that is rejected and raised again is asked a second time (absent: the first). */
  round?: number;
  /** The stage the work item waited in when it was asked (absent in a ledger written before this was kept). */
  waiting?: Stage;
}

export interface HumanTraceDeps {
  /** Where the ledger is kept (a JSON file). */
  file: string;
  /** Add an event to a run's trace; null when the run has no trace any more. */
  append(runId: string, body: TraceEventBody): unknown | null;
  /** Who a history entry's `by` is, for the trace ("ui" → the person's name). */
  actor?(by: string): string;
  now?(): number;
}

/** The stage a decision made at `at` was waited for in: the one the work item left at that moment. */
function lastWaited(f: Feature, at: string | undefined): Stage | undefined {
  if (!at) return undefined;
  for (let i = f.history.length - 1; i >= 0; i--) if (f.history[i].ts <= at || Date.parse(f.history[i].ts) - Date.parse(at) <= 60_000) return f.history[i].from ?? undefined;
  return undefined;
}

/** Who decided: the history entry that left the waiting stage at (or just before) the decision. */
function decidedBy(f: Feature, waiting: Stage, at: string | undefined): string {
  let by = "ui";
  for (const h of f.history) {
    if (h.from !== waiting) continue;
    if (at && h.ts > at && Date.parse(h.ts) - Date.parse(at) > 60_000) break;
    by = h.by;
  }
  return by;
}

/**
 * The id of a request's events in a trace: the item's id the first time it
 * is asked, `<item id>#<n>` the n-th time. Gate ids are fixed per work item
 * (the same gate is raised again after a rejection), so each round is its
 * own step — also when two rounds land in the same run's trace.
 */
export const humanEventId = (id: string, round: number): string => (round > 1 ? `${id}#${round}` : id);

export class HumanTrace {
  private ledger: Record<string, LedgerEntry> | null = null;

  constructor(private readonly deps: HumanTraceDeps) {}

  private load(): Record<string, LedgerEntry> {
    if (this.ledger) return this.ledger;
    try {
      const raw = JSON.parse(fs.readFileSync(this.deps.file, "utf8"));
      this.ledger = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, LedgerEntry>) : {};
    } catch {
      this.ledger = {};
    }
    return this.ledger;
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.deps.file), { recursive: true });
      const tmp = `${this.deps.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.ledger ?? {}));
      fs.renameSync(tmp, this.deps.file);
    } catch {
      /* the ledger is then rebuilt from what is asked next time; nothing is lost but a possible repeat */
    }
  }

  private iso(): string {
    return new Date(this.deps.now ? this.deps.now() : Date.now()).toISOString();
  }

  /**
   * The run and step an item that waits now was written to. Undefined when
   * it was not written (no run raised it, or its trace is gone) and when
   * what was written is an earlier round that has been answered.
   */
  where(id: string): { runId: string; node: string } | undefined {
    const e = this.load()[id];
    return e && !e.respondedAt ? { runId: e.runId, node: `human:${humanEventId(id, e.round ?? 1)}` } : undefined;
  }

  /**
   * Write what is new: a request for every pending gate and open question
   * that is not in a trace yet — or that is asked again after it was
   * answered — and an answer for every one that was decided since. Returns
   * how many events were written. Never throws.
   */
  sync(features: Feature[], runs: InboxRun[], lc: Lifecycle = FALLBACK_LIFECYCLE): number {
    const ledger = this.load();
    let written = 0;
    const actor = (by: string) => (this.deps.actor ? this.deps.actor(by) : by);
    const request = (id: string, kind: "gate" | "question", run: InboxRun | undefined, waiting: Stage, body: (eventId: string) => TraceEventBody): void => {
      const prev = ledger[id];
      if (!run) return;
      if (prev && !prev.respondedAt) {
        // In a trace and not answered: the same request still — unless another run has raised it since
        // (it was decided and asked again while nobody looked: the earlier round is closed without its answer).
        if (run.id === prev.runId || run.startedAt <= prev.requestedAt) return;
        try {
          this.deps.append(prev.runId, { type: "human.response", id: humanEventId(id, prev.round ?? 1), kind, answer: "decided (the answer was not recorded)", actor: actor("ui") });
        } catch {
          return;
        }
        written++;
      }
      const round = prev ? (prev.round ?? 1) + 1 : 1;
      try {
        if (this.deps.append(run.id, body(humanEventId(id, round))) === null) return;
      } catch {
        return;
      }
      ledger[id] = { runId: run.id, requestedAt: this.iso(), waiting, ...(round > 1 ? { round } : {}) };
      written++;
    };
    const respond = (id: string, body: (eventId: string, waiting: Stage | undefined) => TraceEventBody): void => {
      const e = ledger[id];
      if (!e || e.respondedAt) return;
      try {
        // A trace that is gone (retention) cannot take the answer: the entry is closed all the same.
        this.deps.append(e.runId, body(humanEventId(id, e.round ?? 1), e.waiting));
      } catch {
        return;
      }
      e.respondedAt = this.iso();
      written++;
    };
    for (const f of features) {
      for (const g of f.gates ?? []) {
        const id = gateItemId(f.key, g.id);
        if (g.status === "pending") {
          const signoff = signoffAt(lc, f.stage);
          const waiting: Stage = f.stage;
          request(id, "gate", raisingRun(f, f.stage, runs), waiting, (eventId) => ({ type: "human.request", id: eventId, kind: "gate", prompt: gateRequest(f, g, signoff, lc), options: ["approve", "reject"] }));
        } else {
          respond(id, (eventId, waited) => {
            // The stage it waited in was kept with the request; a ledger from before that tells a sign-off by where the work item is.
            const waiting: Stage = waited ?? lastWaited(f, g.decidedAt) ?? f.stage;
            return { type: "human.response", id: eventId, kind: "gate", answer: g.note ? `${g.status}: ${g.note}` : g.status, actor: actor(decidedBy(f, waiting, g.decidedAt)) };
          });
        }
      }
      for (const q of f.questions ?? []) {
        const id = questionItemId(f.key, q.id);
        const asking = lc.question ?? f.stage;
        if (!q.answer) request(id, "question", raisingRun(f, asking, runs), asking, (eventId) => questionRequest(eventId, q));
        else respond(id, (eventId, waited) => ({ type: "human.response", id: eventId, kind: "question", answer: q.answer as string, actor: actor(decidedBy(f, waited ?? asking, q.answeredAt)) }));
      }
    }
    if (written) this.save();
    return written;
  }
}

function questionRequest(id: string, q: Question): TraceEventBody {
  return { type: "human.request", id, kind: "question", prompt: q.context ? `${q.text}\n\n${q.context}` : q.text };
}
