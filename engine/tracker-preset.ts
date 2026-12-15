/**
 * Applying a connector preset's suggested tracker settings to the tracker
 * settings that are already there.
 *
 * A preset suggests what usually goes with its tracker: the provider label,
 * a key pattern, an issue address with a placeholder host, the tracker's own
 * status categories and a stage → status map. Applying it must not undo what
 * a person already set up, so this module plans the change instead of
 * overwriting:
 *
 *  - an issue address that is set is kept, and a suggested address that still
 *    has a placeholder in it is never written;
 *  - the status map is merged stage by stage: on the same tracker the entries
 *    already there win and the suggestion only fills the stages that have
 *    none; when the tracker changes, the suggestion wins for the stages it
 *    names and the other stages are kept;
 *  - the key pattern is replaced only when the tracker changes;
 *  - status categories belong to one tracker: on the same tracker they are
 *    merged category by category (what is there wins), on another they are
 *    replaced, or removed when the suggestion has none.
 *
 * The plan lists every change (for a confirmation), what was kept in spite
 * of the suggestion, and what is left for a person to fill in.
 *
 * Pure and dependency-free: the client uses it for the "Apply These Tracker
 * Settings" button and the tests call it directly.
 */

/** The marker a preset uses where a person has to fill something in. */
export const PLACEHOLDER = "REPLACE-ME";

/** Whether a value still carries a preset's placeholder. */
export function hasPlaceholder(value: unknown): boolean {
  return typeof value === "string" && value.includes(PLACEHOLDER);
}

type Settings = Record<string, unknown>;

export interface TrackerSettingChange {
  /** Dotted path under `tracker`, e.g. `statusMap.in_review`. */
  path: string;
  /** Undefined: the setting is new. */
  from?: unknown;
  /** Undefined: the setting is removed. */
  to?: unknown;
}

export interface TrackerSettingsPlan {
  /** The tracker settings after the change, complete: what to save. */
  tracker: Settings;
  /** What saving changes, in the order of the suggestion. Empty: nothing to do. */
  changes: TrackerSettingChange[];
  /** Suggested values that were not taken, each with the reason. */
  kept: Array<{ path: string; value: unknown; suggested: unknown; reason: string }>;
  /** What a person still has to set by hand. */
  todo: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** `Object.hasOwn`, spelled for the client's older library target. */
const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isSet = (v: unknown): boolean => v !== undefined && v !== null && v !== "" && !(isObject(v) && !Object.keys(v).length);
const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/**
 * What applying `suggested` (a preset's `settings.tracker`) to `current`
 * (config `tracker`) would do. Neither argument is changed.
 */
export function planTrackerSettings(current: Settings, suggested: Settings): TrackerSettingsPlan {
  const tracker = clone(current);
  const changes: TrackerSettingChange[] = [];
  const kept: TrackerSettingsPlan["kept"] = [];
  const todo: string[] = [];
  const put = (path: string, to: unknown): void => {
    const keys = path.split(".");
    let at: Settings = tracker;
    for (const k of keys.slice(0, -1)) {
      if (!isObject(at[k])) at[k] = {};
      at = at[k] as Settings;
    }
    const last = keys[keys.length - 1];
    const from = at[last];
    if (same(from, to)) return;
    if (to === undefined) delete at[last];
    else at[last] = clone(to);
    changes.push({ path, ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to: clone(to) } : {}) });
  };
  const keep = (path: string, value: unknown, was: unknown, reason: string): void => {
    if (!same(value, was)) kept.push({ path, value, suggested: was, reason });
  };

  const provider = typeof suggested.provider === "string" ? suggested.provider : undefined;
  const before = typeof current.provider === "string" ? current.provider : "";
  /** Another tracker than the one set up (or none set up yet): its conventions replace the old ones. */
  const switching = provider !== undefined && provider !== before;
  if (provider !== undefined) put("provider", provider);

  for (const [key, value] of Object.entries(suggested)) {
    if (key === "provider" || key === "statusMap" || key === "statusCategories") continue;
    const have = current[key];
    if (key === "issueUrlTemplate") {
      if (isSet(have)) {
        keep(key, have, value, "an issue address is already set");
        if (hasPlaceholder(have)) todo.push(`The issue address still has a placeholder in it (${String(have)}): set your own under Workflow.`);
        else if (switching) todo.push(`The issue address is unchanged (${String(have)}): check under Workflow that it is the one of this tracker.`);
      } else if (hasPlaceholder(value)) {
        todo.push(`Set the issue address under Workflow — for this tracker it looks like ${String(value)}, with your own name in place of ${PLACEHOLDER}.`);
      } else put(key, value);
      continue;
    }
    if (hasPlaceholder(value)) {
      if (!isSet(have)) todo.push(`Set ${key} under Workflow (it looks like ${String(value)}).`);
      continue;
    }
    if (isSet(have) && !switching) keep(key, have, value, "already set for this tracker");
    else put(key, value);
  }

  // Stage → status: one decision per stage.
  if (isObject(suggested.statusMap)) {
    const have = isObject(current.statusMap) ? current.statusMap : {};
    for (const [stage, target] of Object.entries(suggested.statusMap)) {
      if (has(have, stage) && !switching) keep(`statusMap.${stage}`, have[stage], target, "this stage already has a status");
      else put(`statusMap.${stage}`, target);
    }
  }

  // The tracker's own status names per category: they mean nothing on another tracker.
  const cats = isObject(suggested.statusCategories) ? suggested.statusCategories : undefined;
  const haveCats = isObject(current.statusCategories) ? current.statusCategories : undefined;
  if (switching) {
    if (cats) {
      for (const c of Object.keys(haveCats ?? {})) if (!has(cats, c)) put(`statusCategories.${c}`, undefined);
      for (const [c, names] of Object.entries(cats)) put(`statusCategories.${c}`, names);
    } else if (haveCats) put("statusCategories", undefined);
  } else if (cats) {
    for (const [c, names] of Object.entries(cats)) {
      if (haveCats && has(haveCats, c)) keep(`statusCategories.${c}`, haveCats[c], names, "this category already has its statuses");
      else put(`statusCategories.${c}`, names);
    }
  }

  return { tracker, changes, kept, todo };
}

/** A setting's value on one line, for the confirmation. */
export function settingText(value: unknown): string {
  if (value === undefined) return "(not set)";
  if (typeof value === "string") return value === "" ? "(empty)" : value;
  if (Array.isArray(value)) return value.map((v) => settingText(v)).join(", ");
  if (isObject(value)) {
    const { transition, status } = value as { transition?: unknown; status?: unknown };
    if (typeof transition === "string") return `transition "${transition}"${typeof status === "string" ? ` → ${status}` : ""}`;
    if (typeof status === "string" && Object.keys(value).length === 1) return status;
  }
  return JSON.stringify(value);
}
