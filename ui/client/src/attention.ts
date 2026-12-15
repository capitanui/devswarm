/**
 * The work items that need the person right now, in the order the work
 * item drawer steps through them. (The Inbox screen lists every waiting
 * item, of work items and otherwise, from GET /api/inbox.)
 */
import type { Feature } from "./types";
import { lifecycleNow, stageOf, stageText } from "./work/workflow";

export type AttentionKind = "failed" | "blocked" | "questions" | "approval" | "signoff";

export interface AttentionItem {
  key: string;
  title: string;
  kind: AttentionKind;
  /** e.g. "3 Questions To Answer". */
  reason: string;
  /** One-line hint of what's waiting (first open question, error, …). */
  preview?: string;
  /** When the feature entered its current stage (ISO). */
  since: string;
  /** Parked to backlog — still has open items, but the human set it aside. */
  parked: boolean;
}

const KIND_META: Record<AttentionKind, { label: string; icon: string; order: number }> = {
  failed: { label: "Failed", icon: "!", order: 0 },
  blocked: { label: "Blocked", icon: "■", order: 1 },
  questions: { label: "Questions", icon: "?", order: 2 },
  approval: { label: "Approval", icon: "✓", order: 3 },
  signoff: { label: "Sign-Off", icon: "◎", order: 4 },
};

function stageSince(f: Feature): string {
  for (let i = f.history.length - 1; i >= 0; i--) {
    if (f.history[i].to === f.stage) return f.history[i].ts;
  }
  return f.updatedAt;
}

function oneLine(s: string | undefined, max = 140): string | undefined {
  if (!s) return undefined;
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function classify(f: Feature): Omit<AttentionItem, "key" | "title" | "since" | "parked"> | null {
  const open = f.questions.filter((q) => !q.answer);
  const pendingGates = f.gates.filter((g) => g.status === "pending");
  if (f.stage === "failed") {
    return { kind: "failed", reason: "Failed — Retry or Fix", preview: oneLine(f.error) };
  }
  if (f.stage === "blocked") {
    const last = f.history[f.history.length - 1];
    return { kind: "blocked", reason: "Blocked", preview: oneLine(f.error ?? last?.note) };
  }
  if (f.hold) {
    // The engine will not start this stage's agent: a capability to connect in Settings, or a broken definition.
    return { kind: "blocked", reason: f.hold.missing.length ? "Waiting For A Connector" : "Agent Definition Invalid", preview: oneLine(f.hold.reason) };
  }
  const l = lifecycleNow();
  const def = stageOf(l, f.stage);
  if (def?.waits === "question" || open.length > 0) {
    const n = open.length || 1;
    return {
      kind: "questions",
      reason: `${n} Question${n === 1 ? "" : "s"} To Answer`,
      preview: oneLine(open[0]?.text),
    };
  }
  if (def?.waits === "signoff") {
    return { kind: "signoff", reason: `${def.label} — Validate & Sign Off`, preview: oneLine(f.testRuns[f.testRuns.length - 1]?.summary) };
  }
  if (def?.waits === "gate" || pendingGates.length > 0) {
    // Where an approval leads: what the pending gate says, else what the stage says.
    const to = pendingGates[0]?.stage ?? def?.next;
    return { kind: "approval", reason: `${def?.waits === "gate" ? def.label : "Approval Needed"}${to ? ` — Approve To Move On To ${stageText(l, to)}` : ""}`, preview: oneLine(f.analysis?.replace(/^#+\s*/gm, "")) };
  }
  return null;
}

/** Items needing attention, most urgent kind first, then longest-waiting first. */
export function attentionItems(features: Feature[]): AttentionItem[] {
  const out: AttentionItem[] = [];
  for (const f of features) {
    if (f.stage === "done" || f.stage === "canceled" || f.stage === "candidate") continue;
    const c = classify(f);
    if (!c) continue;
    out.push({ ...c, key: f.key, title: f.title, since: stageSince(f), parked: f.stage === "backlog" });
  }
  return out.sort(
    (a, b) => KIND_META[a.kind].order - KIND_META[b.kind].order || a.since.localeCompare(b.since),
  );
}
