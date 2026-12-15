/**
 * Config migration: version 2 → version 3.
 *
 * Up to version 2 three views were part of every installation: the team's
 * backlog to claim from, the list of one's open pull requests and the list of
 * review requests. In version 3 each is an optional module, off unless the
 * config switches it on:
 *
 *   modules.teamPool.enabled        the team backlog (config `tracker.pool`)
 *   modules.myPullRequests.enabled  one's open pull requests (config `prs`)
 *   modules.reviewRequests.enabled  review requests (config `reviews`)
 *
 * A version-2 installation had all three, so its profile gets all three
 * switched on: nothing it showed or ran goes away. A switch the file already
 * carries is kept. Nothing else changes shape: `tracker.pool`, `prs`,
 * `reviews` and the `schedules` entries stay where they are.
 *
 * Pure, Node built-ins only, no imports from the rest of the engine.
 */

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The modules that were built in before version 3. */
export const V2_BUILT_IN_MODULES: readonly string[] = ["teamPool", "myPullRequests", "reviewRequests"];

export interface V2MigrationOptions {
  /** The layer is the profile (the description of the install), not the local overrides: the switches are written to it. */
  profile?: boolean;
  notes?: string[];
}

/** One version-2 file (profile or local layer) in the version-3 shape. Returns a new object. */
export function migrateV2Layer(v2: Record<string, any>, opts: V2MigrationOptions = {}): Record<string, any> {
  const out: Record<string, any> = JSON.parse(JSON.stringify(v2));
  if (out.version !== undefined) out.version = 3;
  if (!opts.profile) return out;
  const modules: Record<string, any> = isObject(out.modules) ? out.modules : {};
  const switched: string[] = [];
  for (const id of V2_BUILT_IN_MODULES) {
    if (isObject(modules[id]) && typeof modules[id].enabled === "boolean") continue;
    modules[id] = { enabled: true };
    switched.push(id);
  }
  out.modules = modules;
  if (switched.length) opts.notes?.push(`the team backlog, your pull requests and review requests are optional modules now; this installation had them, so they were switched on (modules.${switched.join(", modules.")}) — switch off what you do not use in Settings → Modules`);
  return out;
}
