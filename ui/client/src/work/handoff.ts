/**
 * A work item's hand-offs: every agent run it went through, joined by what
 * each passed on, with the gates where a person decided and the moves back
 * to an earlier stage drawn as such. Pure: built from the flow the server
 * answers (GET /api/flows/:key) and, for what is waiting now, the work
 * item's gates and questions.
 *
 *   run     an agent run (or a sub-agent inside one): its stage, its status,
 *           its cost, and the stage moves it made
 *   gate    a person's decision: an approval, an answer, a sign-off — decided
 *           or still pending (then it links to the inbox item)
 *   move    a stage move nobody's run made: parked, retried, stopped, closed
 *
 * An edge joins each node to the next and says what was handed over (the
 * analysis, the diff, the review verdict …) or, for a move to an earlier
 * stage, that it is a bounce back.
 */
import type { Flow, FlowEvent, FlowStep, FlowTransition } from "../runTypes";
import { lifecycleNow, type Lifecycle } from "./workflow";

/** The lifecycle in order (its stage ids); a move to a lower index is a bounce back. Stages outside it (parked, blocked, failed, closed) are asides. */
const order = (l: Lifecycle): string[] => l.stages.map((s) => s.id);
/** The stages where the work item waits on a person, and for what. */
const waitsIn = (l: Lifecycle, stage: string | null | undefined): "question" | "gate" | "signoff" | undefined => (stage ? l.stages.find((s) => s.id === stage)?.waits : undefined);
/** What a stage hands to the next one. */
const artefactOf = (l: Lifecycle, stage: string | null | undefined): string | undefined => (stage ? l.stages.find((s) => s.id === stage)?.artefact : undefined);
/** History authors that are a person or the scheduler, not an agent. */
const PEOPLE: ReadonlySet<string> = new Set(["ui", "human", "user", "slack", "cli"]);

export type MoveKind = "forward" | "bounce" | "aside";

export interface StageMove {
  from: string | null;
  to: string;
  by: string;
  at: string;
  note?: string;
  kind: MoveKind;
}

export type HandoffNode =
  | { type: "run"; id: string; step: FlowStep; stage?: string; moves: StageMove[]; live: boolean }
  | { type: "gate"; id: string; kind: "question" | "gate" | "signoff"; state: "pending" | "approved" | "rejected" | "answered"; stage: string; to?: string; by?: string; at: string; note?: string; inboxId?: string }
  | { type: "move"; id: string; move: StageMove };

export interface HandoffEdge {
  from: string;
  to: string;
  /** What was handed over, or what the move was. */
  label: string;
  kind: MoveKind;
}

export interface RailStage {
  stage: string;
  visits: number;
  current: boolean;
}

export interface Handoff {
  nodes: HandoffNode[];
  edges: HandoffEdge[];
  /** Moves back to an earlier stage. */
  bounces: number;
  /** Every stage the work item visited, in lifecycle order (asides last). */
  rail: RailStage[];
}

/** What a pending gate or open question of the work item looks like to the timeline. */
export interface Waiting {
  kind: "question" | "gate" | "signoff";
  /** The inbox item's id. */
  inboxId: string;
  stage: string;
  since: string;
  prompt?: string;
}

export function moveKind(from: string | null, to: string, l: Lifecycle = lifecycleNow()): MoveKind {
  const stages = order(l);
  const a = from === null ? -1 : stages.indexOf(from);
  const b = stages.indexOf(to);
  if (b < 0 || (from !== null && a < 0)) return "aside";
  // Answers go back to the stage that asked: that is the way on, not a bounce.
  if (waitsIn(l, from) === "question") return "forward";
  return b < a ? "bounce" : "forward";
}

const toMove = (t: FlowTransition | FlowEvent, l: Lifecycle): StageMove => ({ from: t.from, to: t.to, by: t.by, at: t.ts, ...(t.note ? { note: t.note } : {}), kind: moveKind(t.from, t.to, l) });

/** Who an author of a move is, for people: "You", "Scheduler", or the agent's name. */
export function whoLabel(by: string, nameOf: (agent: string) => string = (a) => a): string {
  if (by === "ui" || by === "human" || by === "user" || by === "cli") return "You";
  if (by === "slack") return "You (chat)";
  if (by === "cron") return "Scheduler";
  return nameOf(by);
}

/** What an edge says: the artefact of the stage that was left, or what kind of move it was. */
export function edgeLabel(m: StageMove, l: Lifecycle = lifecycleNow()): string {
  const artefact = artefactOf(l, m.from);
  if (m.kind === "bounce") return artefact ? `bounced back with ${artefact}` : "bounced back";
  if (m.kind === "aside") return m.to === "backlog" ? "parked" : m.to === "failed" ? "failed" : m.to === "blocked" ? "blocked" : m.to === "canceled" ? "closed" : m.from === "backlog" ? "resumed" : "retried";
  return artefact || "handed on";
}

export function buildHandoff(flow: Flow, waiting: Waiting[] = [], opts: { hide?: ReadonlySet<string>; lifecycle?: Lifecycle } = {}): Handoff {
  const l = opts.lifecycle ?? lifecycleNow();
  const nodes: HandoffNode[] = [];
  /** The move that led to each node (what the edge into it says). */
  const lead = new Map<string, StageMove>();
  let last: StageMove | undefined;
  for (const item of flow.items) {
    if (item.type === "event") {
      const m = toMove(item, l);
      const waited = waitsIn(l, item.from);
      if (waited && PEOPLE.has(item.by)) {
        // A person left a waiting stage: that is the decision.
        const rejected = m.kind === "bounce" && waited !== "question";
        nodes.push({ type: "gate", id: item.id, kind: waited, state: waited === "question" ? "answered" : rejected ? "rejected" : "approved", stage: item.from as string, to: item.to, by: item.by, at: item.ts, ...(item.note ? { note: item.note } : {}) });
      } else nodes.push({ type: "move", id: item.id, move: m });
      if (last) lead.set(item.id, last);
      last = m;
      continue;
    }
    if (opts.hide?.has(item.agent)) continue;
    const moves = item.transitions.map((t) => toMove(t, l));
    nodes.push({ type: "run", id: item.id, step: item, ...(item.stageAtStart ? { stage: item.stageAtStart } : {}), moves, live: item.status === "running" });
    if (last) lead.set(item.id, last);
    if (moves.length) last = moves[moves.length - 1];
  }
  for (const w of waiting) {
    const id = `waiting:${w.inboxId}`;
    nodes.push({ type: "gate", id, kind: w.kind, state: "pending", stage: w.stage, at: w.since, inboxId: w.inboxId, ...(w.prompt ? { note: w.prompt } : {}) });
    if (last) lead.set(id, last);
  }
  const edges: HandoffEdge[] = [];
  for (let i = 1; i < nodes.length; i++) {
    const m = lead.get(nodes[i].id);
    edges.push({ from: nodes[i - 1].id, to: nodes[i].id, label: m ? edgeLabel(m, l) : "then", kind: m?.kind ?? "forward" });
  }
  const visits = new Map<string, number>();
  for (const p of flow.path) visits.set(p.stage, (visits.get(p.stage) ?? 0) + 1);
  if (!visits.has(flow.stage)) visits.set(flow.stage, 1);
  const stages = order(l);
  const place = (s: string) => (stages.indexOf(s) < 0 ? stages.length : stages.indexOf(s));
  const rail = [...visits.entries()].sort((a, b) => place(a[0]) - place(b[0])).map(([stage, n]) => ({ stage, visits: n, current: stage === flow.stage }));
  let bounces = 0;
  for (let i = 1; i < flow.path.length; i++) if (moveKind(flow.path[i - 1].stage, flow.path[i].stage, l) === "bounce") bounces++;
  return { nodes, edges, bounces, rail };
}

/** The pending gates and open questions of a work item, as the timeline's last nodes. */
export function waitingOf(f: { key: string; stage: string; updatedAt: string; gates: { id: string; status: string; stage: string }[]; questions: { id: string; text: string; answer?: string }[]; history: { to: string; ts: string }[] }, l: Lifecycle = lifecycleNow()): Waiting[] {
  let since = f.updatedAt;
  for (let i = f.history.length - 1; i >= 0; i--)
    if (f.history[i].to === f.stage) {
      since = f.history[i].ts;
      break;
    }
  const stageFor = (kind: "question" | "gate" | "signoff"): string => l.stages.find((s) => s.waits === kind)?.id ?? f.stage;
  // A pending gate is a sign-off when the work item waits in the stage that waits for one.
  const signoff = waitsIn(l, f.stage) === "signoff";
  const out: Waiting[] = [];
  for (const q of f.questions) if (!q.answer) out.push({ kind: "question", inboxId: `question:${f.key}:${q.id}`, stage: stageFor("question"), since, prompt: q.text });
  for (const g of f.gates) if (g.status === "pending") out.push({ kind: signoff ? "signoff" : "gate", inboxId: `gate:${f.key}:${g.id}`, stage: signoff ? f.stage : stageFor("gate"), since });
  return out;
}
