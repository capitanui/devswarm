/**
 * Scheduling shared by the server's background jobs.
 *
 * 1. The shared cadence of the SYNC jobs (my pull requests, review requests, pr-sync,
 *    the conflict monitor): how often they run and whether they run at
 *    weekends. Manual refreshes from the UI or slash commands ignore this.
 *    Config: `schedules.sync` { interval, weekdaysOnly }. Env overrides:
 *    SYNC_INTERVAL (e.g. "1h", "30m"), SYNC_WEEKDAYS_ONLY=0|1. A job's own
 *    setting (`schedules.<job>.interval`, or its env var) wins over the shared
 *    interval.
 *
 * 2. The timers themselves. Jobs arm their intervals through `every()`, so
 *    that a config change can drop them all (`clearScheduled`) and arm again
 *    with the new cadences, without a restart.
 */
import { MAX_TIMER_MS, loadConfig, syncScheduleOf } from "../../engine/config.ts";

export const HOUR_MS = 60 * 60 * 1000;

export interface SyncSchedule {
  intervalMs: number;
  weekdaysOnly: boolean;
}

let current: SyncSchedule = { intervalMs: HOUR_MS, weekdaysOnly: true };

/** Load the shared schedule (config, then env). Called at boot and again whenever the config changes. */
export async function loadSyncSchedule(): Promise<SyncSchedule> {
  try {
    current = syncScheduleOf(loadConfig());
  } catch {
    /* invalid config: keep the schedule in effect */
  }
  return current;
}

export function syncSchedule(): SyncSchedule {
  return current;
}

/** Whether scheduled syncs may run now: Monday–Friday (local time) unless weekdaysOnly is off. */
export function syncWindowOpen(now: Date = new Date()): boolean {
  if (!current.weekdaysOnly) return true;
  const day = now.getDay(); // 0 = Sunday, 6 = Saturday
  return day >= 1 && day <= 5;
}

export function describeSchedule(): string {
  const mins = Math.round(current.intervalMs / 60_000);
  const every = mins % 60 === 0 ? `${mins / 60}h` : `${mins}m`;
  return `every ${every}${current.weekdaysOnly ? ", Mon–Fri only" : ""}`;
}

const timers = new Set<NodeJS.Timeout>();

/**
 * `setInterval` for a background job: unref'd and dropped by `clearScheduled`.
 * The delay is capped at what a timer can take: Node turns a longer one into
 * 1 ms, which would relaunch the job continuously. The config rejects such an
 * interval; this covers the environment overrides.
 */
export function every(fn: () => void, ms: number): void {
  const t = setInterval(fn, Math.min(ms, MAX_TIMER_MS));
  t.unref();
  timers.add(t);
}

/** Stop every job timer armed through `every` (before arming again from a changed config). */
export function clearScheduled(): void {
  for (const t of timers) clearInterval(t);
  timers.clear();
}
