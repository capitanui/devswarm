/**
 * Team backlog (module `teamPool`) — the engine side.
 *
 * A backlog issue is a record in the stage `candidate`: found by discovery in
 * the team's backlog (source `team-pool`) or fetched by its key (`manual`),
 * and out of the lifecycle until the person claims it. This file is what the
 * engine does with candidates:
 *
 *   pruneCandidates()  drop the candidates that left the backlog
 *   applyClaim()       intent `claim`: candidate → the first stage of the lifecycle, assign on the tracker
 *   applyDismiss()     intent `dismiss`: hide a candidate
 *
 * engine/cli.ts imports it only while the module is on. While it is off no
 * candidate is created, `claim` and `dismiss` are refused, and nothing here
 * is loaded. The stage itself stays part of the record's shape
 * (engine/state.ts): records written while the module was on keep loading.
 */
import { deleteFeature, lifecycle, listFeatures, log as logFeature, nowIso, saveFeature, transition, type Feature, type Intent } from "./state.js";

export interface CandidateChange {
  intent: "claim" | "dismiss";
  key: string;
  ok: boolean;
  detail: string;
}

/**
 * A candidate that vanished from the backlog was closed, moved, or taken by
 * someone else — drop it so the list only shows claimable work. One fetched
 * by its key was never in the backlog query, so it stays until claimed,
 * dismissed or deleted. Returns the keys removed.
 */
export async function pruneCandidates(seen: ReadonlySet<string>): Promise<string[]> {
  const pruned: string[] = [];
  for (const f of await listFeatures()) {
    if (f.stage === "candidate" && f.source !== "manual" && !seen.has(f.key)) {
      await deleteFeature(f.key);
      pruned.push(f.key);
    }
  }
  return pruned;
}

export async function applyClaim(f: Feature, intent: Extract<Intent, { kind: "claim" }>): Promise<CandidateChange> {
  if (f.stage !== "candidate") {
    return { intent: "claim", key: f.key, ok: false, detail: `not a candidate (stage=${f.stage})` };
  }
  f.source = "assigned";
  f.dismissed = undefined;
  transition(f, lifecycle().entry, intent.by ?? "ui", "claimed from the team backlog");
  // Assign on the tracker; keep any status sync the transition may have queued.
  f.trackerSync = {
    ...(f.trackerSync?.status === "pending" ? f.trackerSync : {}),
    assignToMe: true,
    status: "pending",
    queuedAt: nowIso(),
  };
  logFeature(f, intent.by ?? "ui", "info", "claimed from the team backlog; tracker assign-to-me queued");
  await saveFeature(f);
  return { intent: "claim", key: f.key, ok: true, detail: `-> ${f.stage}; assign queued` };
}

export async function applyDismiss(f: Feature, _intent: Extract<Intent, { kind: "dismiss" }>): Promise<CandidateChange> {
  if (f.stage !== "candidate") {
    return { intent: "dismiss", key: f.key, ok: false, detail: `not a candidate (stage=${f.stage})` };
  }
  f.dismissed = true;
  logFeature(f, "ui", "info", "dismissed from the team backlog");
  await saveFeature(f);
  return { intent: "dismiss", key: f.key, ok: true, detail: "dismissed" };
}
