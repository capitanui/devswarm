/**
 * The board's logic: which work items are shown and in which column, the run
 * that is working on each, what each has cost so far, and the order of the
 * list view. Pure.
 */
import { idleDays, isTerminal, type Feature } from "../types";
import { columnOf, lifecycleNow, type BoardColumn } from "./workflow";

export interface BoardRun {
  id: string;
  kind?: string;
  status: string;
  startedAt: string;
  endedAt?: string;
  agent?: string;
  agentName?: string;
  name?: string;
  label?: string;
  target?: { type: string; key?: string };
  usage?: { costUsd: number };
}

export interface BoardFilter {
  /** Text in the key or the title. */
  query: string;
  /** Only open work idle for at least this many days (0 = off). */
  stale: number;
  showCanceled: boolean;
  /** Only the work items with something in the inbox. */
  needsOnly: boolean;
}

export const NO_BOARD_FILTER: BoardFilter = { query: "", stale: 0, showCanceled: false, needsOnly: false };

/** The work items a filter leaves; one in a stage that has no column (a candidate in the pool) is not on the board. */
export function filterFeatures(features: Feature[], f: BoardFilter, needs: (key: string) => boolean, now = Date.now(), columns: readonly BoardColumn[] = lifecycleNow().board): Feature[] {
  const q = f.query.trim().toLowerCase();
  return features.filter((x) => {
    if (columnOf(columns, x.stage) === undefined) return false;
    if (x.stage === "canceled" && !f.showCanceled) return false;
    if (f.stale && (isTerminal(x.stage) || idleDays(x, now) < f.stale)) return false;
    if (f.needsOnly && !needs(x.key)) return false;
    return !q || `${x.key} ${x.title}`.toLowerCase().includes(q);
  });
}

/** The columns in their order, each with its work items, the latest change first. */
export function groupColumns(features: Feature[], columns: readonly BoardColumn[] = lifecycleNow().board): Map<string, Feature[]> {
  const m = new Map<string, Feature[]>();
  for (const col of columns) m.set(col.id, []);
  for (const f of features) {
    const col = columnOf(columns, f.stage);
    if (col) m.get(col)!.push(f);
  }
  for (const list of m.values()) list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return m;
}

/** The run working on each work item now: its lifecycle step first, else whatever else is running on it. */
export function liveRuns(running: BoardRun[]): Map<string, BoardRun> {
  const out = new Map<string, BoardRun>();
  for (const r of running) {
    const key = r.target?.key;
    if (!key || r.status !== "running" || (r.target?.type ?? "feature") !== "feature") continue;
    const have = out.get(key);
    if (!have || (r.kind === "step" && have.kind !== "step")) out.set(key, r);
  }
  return out;
}

export interface Spend {
  costUsd: number;
  /** Runs that reported a cost. */
  measured: number;
  /** Runs that did not (still running, or the harness reported none): the figure is a lower bound. */
  unmeasured: number;
}

/** What the runs in hand spent on each work item. A lower bound: older runs are not in the list. */
export function spendByKey(runs: BoardRun[]): Map<string, Spend> {
  const out = new Map<string, Spend>();
  const seen = new Set<string>();
  for (const r of runs) {
    const key = r.target?.key;
    if (!key || seen.has(r.id)) continue;
    seen.add(r.id);
    const s = out.get(key) ?? { costUsd: 0, measured: 0, unmeasured: 0 };
    if (r.usage && Number.isFinite(r.usage.costUsd)) {
      s.costUsd += r.usage.costUsd;
      s.measured++;
    } else s.unmeasured++;
    out.set(key, s);
  }
  return out;
}

export type SortKey = "key" | "title" | "stage" | "updated" | "idle" | "cost";
export interface Sort {
  key: SortKey;
  dir: "asc" | "desc";
}

export function sortFeatures(features: Feature[], sort: Sort, spend: Map<string, Spend>, stageOrder: readonly string[], now = Date.now()): Feature[] {
  const val = (f: Feature): string | number => {
    switch (sort.key) {
      case "key":
        return f.key;
      case "title":
        return f.title.toLowerCase();
      case "stage":
        return stageOrder.indexOf(f.stage);
      case "updated":
        return f.updatedAt;
      case "idle":
        return idleDays(f, now);
      case "cost":
        return spend.get(f.key)?.costUsd ?? -1;
    }
  };
  const sign = sort.dir === "asc" ? 1 : -1;
  return [...features].sort((a, b) => {
    const x = val(a);
    const y = val(b);
    const c = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    return c * sign || a.key.localeCompare(b.key);
  });
}

/** Clicking a column header: the same column turns round, another starts in its natural direction. */
export function nextSort(cur: Sort, key: SortKey): Sort {
  if (cur.key === key) return { key, dir: cur.dir === "asc" ? "desc" : "asc" };
  return { key, dir: key === "updated" || key === "idle" || key === "cost" ? "desc" : "asc" };
}
