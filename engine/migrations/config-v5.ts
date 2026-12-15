/**
 * Config migration: version 5 → version 6.
 *
 * Up to version 5 what started a job was spread over the config: a cadence
 * per job (`schedules.<job>.interval`, "0" = off), the shared cadence of the
 * sync jobs and its weekend pause (`schedules.sync`), the cadence of the
 * review-requests sync (`reviews.syncInterval`), and two switches for things
 * done without a person (`prs.autoUpdateBranch`, `recovery.auto`). In
 * version 6 all of that is one block, `automation`: a rule per job or
 * decision, with its trigger (engine/automation.ts).
 *
 * This step moves each of those keys to the rule that now says the same:
 *
 *   schedules.tick.interval         automation.rules.tick
 *   schedules.prSync.interval       automation.rules.pr-sync
 *   schedules.prConflict.interval   automation.rules.pr-conflict-monitor
 *   schedules.myPrsSync.interval    automation.rules.my-prs-sync
 *   schedules.myPrsStatus.interval  automation.rules.my-prs-status
 *   reviews.syncInterval            automation.rules.review-requests-sync
 *     an interval → { enabled: true, trigger: { every } }; "0" → { enabled: false }
 *   schedules.sync.interval         automation.schedule.every
 *   schedules.sync.weekdaysOnly     automation.schedule.days (Monday–Friday, or every day)
 *   prs.autoUpdateBranch            automation.rules.pr.update-branch.enabled
 *   recovery.auto                   automation.rules.recovery.enabled
 *
 * Nothing else changes, and a key the file does not set is not written: the
 * defaults of version 6 are the defaults of version 5. `schedules.<job>.model`
 * stays where it is. A value this step cannot read (an interval that is no
 * duration) is carried over as it is, so the validation of the migrated file
 * reports it.
 *
 * Pure, Node built-ins only, no imports from the rest of the engine.
 */

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `schedules.<job>` → the rule that carries its cadence now. */
export const V5_JOB_RULES: Readonly<Record<string, string>> = {
  tick: "tick",
  prSync: "pr-sync",
  prConflict: "pr-conflict-monitor",
  myPrsSync: "my-prs-sync",
  myPrsStatus: "my-prs-status",
};

const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri"];
const ALL_DAYS = [...WEEKDAYS, "sat", "sun"];

/** Whether an interval of version 5 meant "off": 0 in any unit. */
function isOff(v: unknown): boolean {
  if (typeof v === "number") return v === 0;
  return typeof v === "string" && /^\s*0+(?:\.0+)?\s*(?:ms|s|m|h|d)?\s*$/.test(v);
}

export interface V5MigrationOptions {
  /** True for the profile file: its notes are collected. */
  profile?: boolean;
  notes?: string[];
}

/** Whether a layer carries keys of the version-5 shape (for a local file without a version of its own). */
export function hasV5Shape(layer: Record<string, any> | undefined): boolean {
  if (!isObject(layer)) return false;
  const s = layer.schedules;
  if (isObject(s) && (s.sync !== undefined || Object.keys(V5_JOB_RULES).some((job) => isObject(s[job]) && s[job].interval !== undefined))) return true;
  if (isObject(layer.reviews) && layer.reviews.syncInterval !== undefined) return true;
  if (isObject(layer.prs) && layer.prs.autoUpdateBranch !== undefined) return true;
  return isObject(layer.recovery) && layer.recovery.auto !== undefined;
}

/** One layer file of version 5 in the version-6 shape. */
export function migrateV5Layer(v5: Record<string, any>, opts: V5MigrationOptions = {}): Record<string, any> {
  const out: Record<string, any> = { ...v5 };
  const automation: Record<string, any> = isObject(v5.automation) ? { ...v5.automation } : {};
  const rules: Record<string, any> = isObject(automation.rules) ? { ...automation.rules } : {};
  const moved: string[] = [];
  const rule = (id: string, patch: Record<string, any>): void => {
    rules[id] = { ...(isObject(rules[id]) ? rules[id] : {}), ...patch };
  };
  const cadence = (id: string, interval: unknown, from: string): void => {
    if (interval === undefined) return;
    rule(id, isOff(interval) ? { enabled: false } : { enabled: true, trigger: { kind: "schedule", every: interval } });
    moved.push(`${from} → automation.rules.${id}`);
  };

  if (isObject(v5.schedules)) {
    const schedules: Record<string, any> = { ...v5.schedules };
    for (const [job, id] of Object.entries(V5_JOB_RULES)) {
      if (!isObject(schedules[job]) || schedules[job].interval === undefined) continue;
      const { interval, ...rest } = schedules[job];
      cadence(id, interval, `schedules.${job}.interval`);
      schedules[job] = rest;
    }
    if (schedules.sync !== undefined) {
      const sync = schedules.sync;
      if (isObject(sync)) {
        const schedule: Record<string, any> = isObject(automation.schedule) ? { ...automation.schedule } : {};
        if (sync.interval !== undefined) schedule.every = sync.interval;
        if (sync.weekdaysOnly !== undefined) schedule.days = sync.weekdaysOnly === false ? ALL_DAYS : sync.weekdaysOnly === true ? WEEKDAYS : sync.weekdaysOnly;
        if (Object.keys(schedule).length) automation.schedule = schedule;
        moved.push("schedules.sync → automation.schedule");
      }
      delete schedules.sync;
    }
    out.schedules = schedules;
    if (!Object.keys(schedules).length) delete out.schedules;
  }
  if (isObject(v5.reviews) && v5.reviews.syncInterval !== undefined) {
    const { syncInterval, ...rest } = v5.reviews;
    cadence("review-requests-sync", syncInterval, "reviews.syncInterval");
    out.reviews = rest;
    if (!Object.keys(rest).length) delete out.reviews;
  }
  if (isObject(v5.prs) && v5.prs.autoUpdateBranch !== undefined) {
    const { autoUpdateBranch, ...rest } = v5.prs;
    rule("pr.update-branch", { enabled: autoUpdateBranch });
    moved.push("prs.autoUpdateBranch → automation.rules.pr.update-branch.enabled");
    out.prs = rest;
    if (!Object.keys(rest).length) delete out.prs;
  }
  if (isObject(v5.recovery) && v5.recovery.auto !== undefined) {
    const { auto, ...rest } = v5.recovery;
    rule("recovery", { enabled: auto });
    moved.push("recovery.auto → automation.rules.recovery.enabled");
    out.recovery = rest;
    if (!Object.keys(rest).length) delete out.recovery;
  }

  if (Object.keys(rules).length) automation.rules = rules;
  if (Object.keys(automation).length) out.automation = automation;
  if (typeof out.version === "number") out.version = 6;
  if (opts.profile && moved.length) opts.notes?.push(`what starts each job is now in "automation": ${moved.join("; ")}`);
  return out;
}
