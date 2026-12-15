/** Pure data shaping for the Cost Explorer: filtering, series assignment, cumulative sums, scales. */
import { shortModel } from "./format";
import type { CostFilters, CostRow, Metric, Period, SeriesDef, Shape } from "./types";

export const PERIOD_MS: Record<Period, number | null> = {
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
  all: null,
};

export const OTHER_KEY = "__other";
export const TOTAL_KEY = "__total";

/**
 * Number of agents that get their own hue. Three, not five: the per-run chart is a scatter, where
 * every pair of colors can sit side by side, and only the first three palette slots clear the
 * colorblind + normal-vision separation floors for all pairs (validated in light and dark).
 * Everything else folds into "Other".
 */
export const COLORED_SLOTS = 3;
const SLOT_SHAPES: Shape[] = ["circle", "square", "diamond"];

export function metricValue(r: CostRow, metric: Metric): number {
  return metric === "usd" ? r.costUsd : r.totalTokens;
}

export function periodStart(period: Period, now: number, rows: CostRow[]): number {
  const span = PERIOD_MS[period];
  if (span !== null) return now - span;
  return rows.length ? rows[0].t : now - 86_400_000;
}

export function inPeriod(rows: CostRow[], period: Period, now: number): CostRow[] {
  const span = PERIOD_MS[period];
  if (span === null) return rows;
  const from = now - span;
  return rows.filter((r) => r.t >= from);
}

export function matchesQuery(r: CostRow, q: string): boolean {
  if (!q) return true;
  const hay = `${r.target?.key ?? ""} ${r.target?.type ?? ""} ${r.label} ${r.agentName}`.toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

/** Applies every filter except period (callers pass period-scoped rows). `skip` leaves one facet out (for option counts). */
export function applyFacets(rows: CostRow[], f: CostFilters, skip?: "agents" | "models" | "kinds"): CostRow[] {
  return rows.filter(
    (r) =>
      (skip === "agents" || !f.agents.length || f.agents.includes(r.agentName)) &&
      (skip === "models" || !f.models.length || r.models.some((m) => f.models.includes(m))) &&
      (skip === "kinds" || !f.kinds.length || f.kinds.includes(r.kind)) &&
      matchesQuery(r, f.q.trim()),
  );
}

export interface FacetOption {
  value: string;
  label: string;
  title?: string;
  count: number;
}

export function facetOptions(rows: CostRow[], key: "agents" | "models" | "kinds", label: (v: string) => string): FacetOption[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const vals = key === "agents" ? [r.agentName] : key === "models" ? r.models : [r.kind];
    for (const v of new Set(vals)) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([value, count]) => ({ value, label: label(value), count, title: key === "models" ? value : undefined }));
}

export function modelOptionLabel(m: string): string {
  return shortModel(m);
}

/**
 * Agent → color slot, ranked by spend over ALL retained rows (never the filtered set), so a filter
 * never repaints an agent. Metric-independent for the same reason.
 */
export function assignSlots(allRows: CostRow[]): Map<string, number> {
  const spend = new Map<string, number>();
  for (const r of allRows) spend.set(r.agentName, (spend.get(r.agentName) ?? 0) + r.costUsd);
  const ranked = [...spend.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const slots = new Map<string, number>();
  ranked.slice(0, COLORED_SLOTS).forEach(([name], i) => slots.set(name, i));
  return slots;
}

export function seriesKeyOf(agentName: string, slots: Map<string, number>): string {
  return slots.has(agentName) ? agentName : OTHER_KEY;
}

export const SERIES_COLOR = (slot: number) => `var(--cost-s${slot + 1})`;
export const OTHER_COLOR = "var(--cost-other)";
export const TOTAL_COLOR = "var(--cost-total)";

/** Series present in the filtered rows, in fixed slot order, then Other, then Total (only when >1 series). */
export function buildSeries(rows: CostRow[], slots: Map<string, number>): SeriesDef[] {
  const present = new Set(rows.map((r) => seriesKeyOf(r.agentName, slots)));
  const defs: SeriesDef[] = [...slots.entries()]
    .filter(([name]) => present.has(name))
    .sort((a, b) => a[1] - b[1])
    .map(([name, slot]) => ({ key: name, label: name, color: SERIES_COLOR(slot), shape: SLOT_SHAPES[slot], slot }));
  if (present.has(OTHER_KEY)) {
    const otherAgents = new Set(rows.filter((r) => !slots.has(r.agentName)).map((r) => r.agentName));
    defs.push({
      key: OTHER_KEY,
      label: otherAgents.size === 1 ? [...otherAgents][0] : `Other (${otherAgents.size})`,
      color: OTHER_COLOR,
      shape: "triangle",
      slot: -1,
      isOther: true,
    });
  }
  if (defs.length > 1) {
    defs.push({ key: TOTAL_KEY, label: "Total", color: TOTAL_COLOR, shape: "line", slot: -1, isTotal: true });
  }
  return defs;
}

export interface CumulativeData {
  /** Event times; index 0 is the window start (all zeros). */
  times: number[];
  /** series key → cumulative value at each time index. */
  values: Record<string, number[]>;
  /** The run that produced each step (undefined at index 0). */
  runs: (CostRow | undefined)[];
}

export function cumulative(rows: CostRow[], series: SeriesDef[], slots: Map<string, number>, metric: Metric, t0: number): CumulativeData {
  const keys = series.map((s) => s.key);
  const acc: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
  const values: Record<string, number[]> = Object.fromEntries(keys.map((k) => [k, [0]]));
  const times = [Math.min(t0, rows[0]?.t ?? t0)];
  const runs: (CostRow | undefined)[] = [undefined];
  for (const r of rows) {
    const v = metricValue(r, metric);
    const k = seriesKeyOf(r.agentName, slots);
    if (k in acc) acc[k] += v;
    if (TOTAL_KEY in acc) acc[TOTAL_KEY] += v;
    times.push(r.t);
    runs.push(r);
    for (const key of keys) values[key].push(acc[key]);
  }
  return { times, values, runs };
}

// ---------------------------------------------------------------------------
// Scales & ticks
// ---------------------------------------------------------------------------

export function linear(d0: number, d1: number, r0: number, r1: number) {
  const span = d1 - d0 || 1;
  return (v: number) => r0 + ((v - d0) / span) * (r1 - r0);
}

/** Clean 0-based ticks (1 / 2 / 2.5 / 5 × 10ⁿ). */
export function niceTicks(max: number, target = 4): { ticks: number[]; max: number; step: number } {
  if (!(max > 0)) return { ticks: [0, 1], max: 1, step: 1 };
  const raw = max / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? 10 * pow;
  const top = Math.ceil(max / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(Number(v.toPrecision(12)));
  return { ticks, max: top, step };
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Spans shorter than this get clock-time ticks ("14:30"); longer ones get dates ("15 Oct"). */
const CLOCK_SPAN = 36 * HOUR;
const TIME_STEPS = [5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY];

/**
 * X domain fitted to the filtered runs (the period only filters): from the first run's start minus 5%
 * padding to max(now, last run's end). At least 10 minutes wide so a single run isn't a sliver.
 */
export function dataDomain(rows: CostRow[], now: number): [number, number] {
  if (!rows.length) return [now - HOUR, now];
  const first = rows[0].t;
  let lastEnd = rows[rows.length - 1].t;
  for (const r of rows) {
    const e = r.endedAt ? Date.parse(r.endedAt) : r.t + (r.durationMs ?? 0);
    if (Number.isFinite(e) && e > lastEnd) lastEnd = e;
  }
  const t1 = Math.max(now, lastEnd);
  const pad = Math.max((t1 - first) * 0.05, MIN);
  return [Math.min(first - pad, t1 - 10 * MIN), t1];
}

/** Ticks aligned to local minutes/hours/midnights, ~one per `px` pixels. Spans ≥ 36h always tick by day or more. */
export function timeTicks(t0: number, t1: number, width: number, px = 75): { ticks: number[]; step: number; span: number } {
  const want = Math.max(2, Math.floor(width / px));
  const span = Math.max(t1 - t0, 10 * MIN);
  const steps = span >= CLOCK_SPAN ? TIME_STEPS.filter((s) => s >= DAY) : TIME_STEPS;
  const step = steps.find((s) => span / s <= want) ?? steps[steps.length - 1];
  const start = new Date(t0);
  if (step >= DAY) start.setHours(0, 0, 0, 0);
  else if (step >= HOUR) start.setMinutes(0, 0, 0);
  else start.setSeconds(0, 0);
  let t = start.getTime();
  if (step < HOUR) {
    const stepM = step / MIN;
    t += ((stepM - (start.getMinutes() % stepM)) % stepM) * MIN;
  } else if (step < DAY) {
    const stepH = step / HOUR;
    t += ((stepH - (start.getHours() % stepH)) % stepH) * HOUR;
  }
  const ticks: number[] = [];
  for (; t <= t1; t = step >= DAY ? addDays(t, step / DAY) : t + step) if (t >= t0) ticks.push(t);
  return { ticks, step, span };
}

function addDays(t: number, n: number): number {
  const d = new Date(t);
  d.setDate(d.getDate() + n);
  return d.getTime();
}

/** "14:30" when the axis spans < 36h, otherwise "15 Oct". */
export function fmtTimeTick(t: number, span: number): string {
  const d = new Date(t);
  if (span < CLOCK_SPAN) return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${d.getDate()} ${d.toLocaleDateString(undefined, { month: "short" })}`;
}

/** Index of the nearest value in a sorted array. */
export function nearestIndex(sorted: number[], v: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  if (hi < 0) return -1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(sorted[lo - 1] - v) <= Math.abs(sorted[lo] - v)) return lo - 1;
  return lo;
}
