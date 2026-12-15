/**
 * The activity strip: the runs that are going on now (and those that ended a
 * moment ago) as lanes on one time axis. Pure: runs and the time in, lanes
 * with their place on the axis out.
 */
export interface ActivityRun {
  id: string;
  label?: string;
  agentName?: string;
  agent?: string;
  name?: string;
  status: string;
  startedAt: string;
  endedAt?: string;
  target?: { type: string; key?: string };
}

export interface Lane {
  runId: string;
  agent: string;
  label: string;
  target?: string;
  status: string;
  live: boolean;
  startMs: number;
  endMs: number;
  /** Place on the axis, in percent of its width. */
  left: number;
  width: number;
  /** Started before the axis begins. */
  clipped: boolean;
}

export interface Tick {
  at: number;
  left: number;
  /** Minutes (or hours) before now: "now", "5m", "1h". */
  label: string;
}

export interface Activity {
  from: number;
  to: number;
  lanes: Lane[];
  ticks: Tick[];
  running: number;
}

/** A run that ended is shown for this long after. */
export const RECENT_MS = 10 * 60_000;
/** The axis never reaches further back than this; a run that started earlier is clipped. */
export const MAX_SPAN_MS = 6 * 3_600_000;
const MIN_SPAN_MS = 5 * 60_000;
export const MAX_LANES = 12;
const STEPS_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000, 3_600_000, 2 * 3_600_000];

const ago = (ms: number): string => (ms <= 0 ? "now" : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round((ms / 3_600_000) * 10) / 10}h`);

export function buildActivity(runs: ActivityRun[], now: number, opts: { recentMs?: number; maxLanes?: number } = {}): Activity {
  const recentMs = opts.recentMs ?? RECENT_MS;
  const seen = new Set<string>();
  const shown = runs
    .filter((r) => {
      if (seen.has(r.id)) return false;
      seen.add(r.id);
      const start = Date.parse(r.startedAt);
      if (!Number.isFinite(start)) return false;
      if (r.status === "running") return true;
      const end = r.endedAt ? Date.parse(r.endedAt) : NaN;
      return Number.isFinite(end) && now - end <= recentMs;
    })
    .sort((a, b) => Number(b.status === "running") - Number(a.status === "running") || a.startedAt.localeCompare(b.startedAt))
    .slice(0, opts.maxLanes ?? MAX_LANES);
  const earliest = shown.reduce((m, r) => Math.min(m, Date.parse(r.startedAt)), now - MIN_SPAN_MS);
  const from = Math.max(now - MAX_SPAN_MS, Math.min(earliest, now - MIN_SPAN_MS));
  const span = now - from;
  const pct = (ms: number) => Math.round(((ms - from) / span) * 10000) / 100;
  const lanes: Lane[] = shown.map((r) => {
    const live = r.status === "running";
    const startMs = Date.parse(r.startedAt);
    const endMs = live ? now : Math.min(now, Date.parse(r.endedAt as string));
    const s = Math.max(from, Math.min(startMs, now));
    const left = pct(s);
    return {
      runId: r.id,
      agent: r.agentName || r.agent || (r.name ?? "").split(":")[0] || "agent",
      label: r.label ?? "",
      ...(r.target?.key ? { target: r.target.key } : {}),
      status: r.status,
      live,
      startMs,
      endMs,
      left,
      width: Math.max(0.5, Math.round((pct(Math.max(s, endMs)) - left) * 100) / 100),
      clipped: startMs < from,
    };
  });
  const step = STEPS_MS.find((s) => span / s <= 6) ?? STEPS_MS[STEPS_MS.length - 1];
  const ticks: Tick[] = [];
  for (let back = 0; back <= span; back += step) ticks.push({ at: now - back, left: pct(now - back), label: ago(back) });
  return { from, to: now, lanes, ticks: ticks.reverse(), running: lanes.filter((l) => l.live).length };
}
