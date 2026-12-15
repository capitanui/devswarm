import type { SpendToday } from "./StatusStrip";

/**
 * Today's spend from the runs the client holds: the cost of the runs that
 * started today (local time), and how many of today's runs have no known
 * cost — a finished run without a usage record, or a run still in progress.
 * Those are counted, never priced at zero.
 */
export function spendToday(runs: { id: string; startedAt: string; usage?: { costUsd?: number } | null }[], now: number): SpendToday {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const seen = new Set<string>();
  let costUsd = 0;
  let known = 0;
  let unknown = 0;
  for (const r of runs) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const t = Date.parse(r.startedAt);
    if (!Number.isFinite(t) || t < dayStart.getTime() || t > now + 60_000) continue;
    const c = r.usage?.costUsd;
    if (typeof c === "number" && Number.isFinite(c)) {
      costUsd += c;
      known++;
    } else unknown++;
  }
  return { costUsd, runs: known, unknown };
}
