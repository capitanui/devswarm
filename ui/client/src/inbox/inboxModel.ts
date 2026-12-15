/**
 * The inbox as the client reads it (mirror of ui/server/inbox.ts) and the
 * logic of the screen: the order, the counts, what an action sends. Pure.
 */
export type InboxKind = "question" | "gate" | "signoff" | "failed" | "blocked" | "connector" | "automation";

export interface InboxAction {
  id: string;
  label: string;
  tone?: "primary" | "danger" | "warn";
  input?: "answer" | "note";
  intent?: { kind: string; key: string; gateId?: string; questionId?: string };
  recover?: string;
  to?: string;
  /** Settle an automation item: start what a rule asked about, drop it, or resume a rule that paused itself. */
  automation?: { op: "run" | "dismiss" | "resume"; id: string };
}

export interface InboxItem {
  id: string;
  kind: InboxKind;
  key?: string;
  title: string;
  request: string;
  context: {
    stage?: string;
    detail?: string;
    lastRun?: { id: string; agent: string; label?: string; status: string; endedAt?: string; reason?: string };
  };
  since: string;
  parked: boolean;
  runId?: string;
  node?: string;
  actions: InboxAction[];
}

export interface InboxCounts {
  total: number;
  parked: number;
  byKind: Partial<Record<InboxKind, number>>;
}

/** One thing automation did (ui/server/automation.ts AutomationRecord). */
export interface AutomationDone {
  id: string;
  at: string;
  rule: string;
  target: string;
  outcome: "decided" | "dry-run";
  item?: { kind: string; key?: string };
  what: string;
  runId?: string;
  /** The conditions the rule read, with their values. */
  facts?: Array<{ id: string; label: string; value: string | number | boolean; ok: boolean }>;
  undo?: { possible: boolean; note?: string; doneAt?: string };
}

export interface InboxAutomation {
  /** Nothing is started or decided automatically. */
  paused: boolean;
  /** What was decided automatically, newest first, for as long as `keepDone` says. */
  done: AutomationDone[];
  keepDone: string;
}

export interface InboxPayload {
  items: InboxItem[];
  counts: InboxCounts;
  automation?: InboxAutomation;
}

export const EMPTY_INBOX: InboxPayload = { items: [], counts: { total: 0, parked: 0, byKind: {} } };

export const KIND_ORDER: InboxKind[] = ["failed", "blocked", "connector", "automation", "question", "gate", "signoff"];

/** What each kind is called, and the icon it is always shown with (shell/icons.tsx names). */
export const KIND_META: Record<InboxKind, { label: string; plural: string; tone: "error" | "warn" | "waiting" | "info" }> = {
  failed: { label: "Failed run", plural: "Failed runs", tone: "error" },
  blocked: { label: "Blocked", plural: "Blocked", tone: "error" },
  connector: { label: "Connector problem", plural: "Connector problems", tone: "warn" },
  automation: { label: "Automation", plural: "Automation", tone: "warn" },
  question: { label: "Question", plural: "Questions", tone: "waiting" },
  gate: { label: "Approval", plural: "Approvals", tone: "waiting" },
  signoff: { label: "Sign-off", plural: "Sign-offs", tone: "info" },
};

export function countInbox(items: InboxItem[]): InboxCounts {
  const byKind: Partial<Record<InboxKind, number>> = {};
  let total = 0;
  let parked = 0;
  for (const i of items) {
    if (i.parked) parked++;
    else {
      total++;
      byKind[i.kind] = (byKind[i.kind] ?? 0) + 1;
    }
  }
  return { total, parked, byKind };
}

/** What the list shows: one kind or all, parked items only when asked for. */
export function visibleItems(items: InboxItem[], filter: InboxKind | null, showParked: boolean): InboxItem[] {
  return items.filter((i) => (showParked || !i.parked) && (!filter || i.kind === filter));
}

/** The item to show: the one the address names, else the first of the list. */
export function selectedItem(items: InboxItem[], id: string | undefined): InboxItem | undefined {
  return (id ? items.find((i) => i.id === id) : undefined) ?? items[0];
}

/** The items of each work item, for the board's "needs you" badges. */
export function inboxByKey(items: InboxItem[]): Map<string, InboxItem[]> {
  const out = new Map<string, InboxItem[]>();
  for (const i of items) {
    if (!i.key) continue;
    const list = out.get(i.key);
    if (list) list.push(i);
    else out.set(i.key, [i]);
  }
  return out;
}

/** "12m", "5h", "3d": how long something has waited. */
export function waited(since: string, now: number): string {
  const ms = now - Date.parse(since);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** Whether an action can be sent with this text: an answer has to say something. */
export function actionReady(a: InboxAction, text: string): boolean {
  return a.input !== "answer" || text.trim().length > 0;
}

/** The intent an action sends, with the person's text where the action takes one. Null for an action that is not an intent. */
export function actionIntent(a: InboxAction, text: string): Record<string, string> | null {
  if (!a.intent) return null;
  const t = text.trim();
  const out: Record<string, string> = { kind: a.intent.kind, key: a.intent.key };
  if (a.intent.gateId) out.gateId = a.intent.gateId;
  if (a.intent.questionId) out.questionId = a.intent.questionId;
  if (a.input === "answer") out.answer = t;
  else if (a.input === "note" && t) out.note = t;
  return out;
}

/** The address of an item, and of the step that stands for it in the run that raised it. */
export const inboxPath = (id?: string): string => (id ? `/inbox/${encodeURIComponent(id)}` : "/inbox");
export const inboxRunPath = (i: Pick<InboxItem, "runId" | "node">): string | undefined => (i.runId ? `/runs/${encodeURIComponent(i.runId)}${i.node ? `?node=${encodeURIComponent(i.node)}` : ""}` : undefined);

/** The inbox item a trace step of a person's request belongs to (the step id is `human:<item id>`, with `#<n>` after it the n-th time the same gate was raised). */
export function inboxIdOfNode(node: string): string | undefined {
  const id = (node.startsWith("human:") ? node.slice("human:".length) : node).replace(/#\d+$/, "");
  return /^(gate|question):.+:.+$/.test(id) ? id : undefined;
}
