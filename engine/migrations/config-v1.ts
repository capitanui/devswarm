/**
 * Config migration: version 1 → version 2.
 *
 * Version 1 described the tracker in one provider's own terms
 * (`tracker.linear.*`, status *types*, an issue-URL prefix) and the code host
 * by a web address. Version 2 is provider-neutral:
 *
 *   tracker.linear.team                        → tracker.team
 *   tracker.linear.assigned.excludeStatusTypes → tracker.assigned.excludeCategories
 *   tracker.linear.pool.statusTypes            → tracker.pool.categories
 *   tracker.linear.statusMap                   → tracker.statusMap
 *   tracker.issueUrlBase                       → tracker.issueUrlTemplate ("…/{key}")
 *   codeHost.urlBase                           → codeHost.host
 *
 * It also added the capability `testenv.provision`, which is written out for
 * a version-1 install so it behaves as before. The old field names appear only
 * here.
 *
 * Pure, Node built-ins only, no imports from the rest of the engine.
 */

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Version-1 status type → neutral status category. */
const V1_STATUS_TYPE: Record<string, string> = {
  triage: "triage",
  backlog: "backlog",
  unstarted: "unstarted",
  started: "started",
  completed: "completed",
  canceled: "canceled",
  duplicate: "canceled",
};

/** The status map version 1 fell back to when the file had none. Written out so a migrated install behaves as before. */
const V1_FALLBACK_STATUS_MAP: Record<string, string> = {
  analyzing: "In Progress",
  implementing: "In Progress",
  in_review: "In Review",
  testing: "In Production",
  done: "Done",
  canceled: "Canceled",
};

/** The provider-native status types of the one tracker version 1 supported, per neutral category (only where they differ). */
const V1_STATUS_CATEGORIES: Record<string, string[]> = { canceled: ["canceled", "duplicate"] };

function categories(types: unknown): string[] | undefined {
  if (!Array.isArray(types)) return undefined;
  return [...new Set(types.map((t) => (typeof t === "string" ? V1_STATUS_TYPE[t] ?? t : t)))];
}

/** "https://host/ws/issue/" → "https://host/ws/issue/{key}"; an origin alone stays as it is (it only validates URLs). */
export function issueUrlTemplateFromBase(base: unknown): string | undefined {
  if (typeof base !== "string" || !base) return undefined;
  try {
    if (new URL(base).pathname === "/") return base;
  } catch {
    return base; // not a URL: leave it for validation to report
  }
  return `${base.endsWith("/") ? base : `${base}/`}{key}`;
}

function hostFromUrl(url: unknown): string | undefined {
  if (typeof url !== "string" || !url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

export interface V1MigrationOptions {
  /** The layer is the profile (the complete description of the install), not the local overrides: defaults version 1 implied are written out. */
  profile?: boolean;
  notes?: string[];
}

/** One version-1 file (profile or local layer) in the version-2 shape. Returns a new object. */
export function migrateV1Layer(v1: Record<string, any>, opts: V1MigrationOptions = {}): Record<string, any> {
  const out: Record<string, any> = JSON.parse(JSON.stringify(v1));
  const notes = opts.notes ?? [];
  if (out.version !== undefined) out.version = 2;

  if (isObject(out.tracker)) {
    const { issueUrlBase, linear, ...tracker } = out.tracker;
    const template = issueUrlTemplateFromBase(issueUrlBase);
    if (template !== undefined && tracker.issueUrlTemplate === undefined) tracker.issueUrlTemplate = template;
    if (isObject(linear)) {
      if (linear.team !== undefined && tracker.team === undefined) tracker.team = linear.team;
      if (isObject(linear.assigned) && tracker.assigned === undefined) {
        const { excludeStatusTypes, ...assigned } = linear.assigned;
        const ex = categories(excludeStatusTypes);
        tracker.assigned = { ...assigned, ...(ex ? { excludeCategories: ex } : {}) };
      }
      if (isObject(linear.pool) && tracker.pool === undefined) {
        const { statusTypes, ...pool } = linear.pool;
        const cats = categories(statusTypes);
        tracker.pool = { ...pool, ...(cats ? { categories: cats } : {}) };
      }
      if (isObject(linear.statusMap) && tracker.statusMap === undefined) tracker.statusMap = linear.statusMap;
      notes.push("tracker settings are provider-neutral now: tracker.linear.* moved to tracker.team, tracker.assigned, tracker.pool and tracker.statusMap");
    }
    if (opts.profile) {
      if (tracker.statusMap === undefined) tracker.statusMap = { ...V1_FALLBACK_STATUS_MAP };
      if (tracker.provider === "linear" && tracker.statusCategories === undefined) tracker.statusCategories = JSON.parse(JSON.stringify(V1_STATUS_CATEGORIES));
    }
    out.tracker = tracker;
  }

  if (isObject(out.codeHost)) {
    const { urlBase, ...codeHost } = out.codeHost;
    const host = hostFromUrl(urlBase);
    if (host && codeHost.host === undefined) codeHost.host = host;
    out.codeHost = codeHost;
  }

  // Version 2 added the capability `testenv.provision`. A connector that could
  // already manage test environments provides it with the same tools.
  if (isObject(out.connectors)) {
    for (const connector of Object.values(out.connectors)) {
      const caps = isObject(connector) && isObject(connector.capabilities) ? connector.capabilities : undefined;
      if (caps && Array.isArray(caps["testenv.instance.manage"]) && caps["testenv.provision"] === undefined) {
        caps["testenv.provision"] = [...caps["testenv.instance.manage"]];
      }
    }
  }

  return out;
}
