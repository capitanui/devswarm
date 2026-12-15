/**
 * The lifecycle's dispatch decision: which agent, if any, should work each
 * feature next. Pure — the engine CLI (`next`) and the tests call it with the
 * feature list, the lifecycle (config `workflow.stages`, engine/lifecycle.ts)
 * and a lease check. Nothing here names a stage: what a stage is, who works
 * it and where it leads is read from the definition.
 */
import type { CapabilityGate } from "./agents.js";
import { lifecycleOfConfig, stageAgentsOf, type SwarmConfig } from "./config.js";
import { isSignoff, pullRequestsMerged, skipTarget, stageAgentMap, stageOf, type Lifecycle } from "./lifecycle.js";
import type { Feature, Stage } from "./state.js";

export interface NextRow {
  key: string;
  stage: Stage;
  nextAgent: string | null;
  reason: string;
  /** Capabilities the stage's agent requires that no connector provides (the row is not dispatched). */
  missing?: string[];
  /** Set when the engine itself moves the feature on — the stage is skipped, or what it waited for has happened: the stage the feature moves to. */
  skipTo?: Stage;
  /** The feature's stage is not in the current workflow: a person has to move it to one that is. */
  orphaned?: true;
}

/** stage → agent id from config; stages without an agent are absent. */
export function stageAgents(cfg: Pick<SwarmConfig, "workflow">): Record<string, string> {
  return stageAgentsOf(cfg);
}

/** What to tell the person about a feature whose stage the workflow no longer has. */
export const orphanedReason = (stage: Stage): string =>
  `stage '${stage}' is not in the current workflow — move the item to a stage that exists (open it on the board and choose Move, or \`set-stage <KEY> <stage> --force\`)`;

/** Human-readable reason a stage has no next agent. */
export function blockedReason(stage: Stage, lc: Lifecycle): string {
  switch (stage) {
    case "candidate":
      return "not claimed yet (an issue of the team backlog); claim it to start the flow";
    case "blocked":
      return "blocked by the human";
    case "done":
      return "feature is done";
    case "canceled":
      return "feature was closed (canceled)";
    case "backlog":
      return "parked in backlog by the human; resume to reactivate";
    case "failed":
      return "feature failed; needs a retry";
  }
  const def = stageOf(lc, stage);
  if (!def) return orphanedReason(stage);
  if (def.kind === "question") return "waiting on the human to answer open questions";
  if (def.kind === "gate") return `waiting on the human to approve (${def.label})`;
  if (isSignoff(def)) return "waiting on the human to validate the change and sign off";
  if (def.kind === "wait") return "waiting for its pull requests to be merged";
  return "no agent is configured for this stage (workflow.stages)";
}

const connectHintOf = (missing: string[]): string => `connect ${missing.map((m) => m.split("|").join(" or ")).join(", ")} in Settings (Connectors)`;

export interface NextInput {
  features: Feature[];
  /** The lifecycle in effect. */
  lifecycle: Lifecycle;
  /** stage → agent id, when it differs from what the lifecycle says (tests). Default: the lifecycle's own. */
  agents?: Record<string, string>;
  /** Keys the human triggered since the last `next`. */
  triggered?: Iterable<string>;
  /** Whether a live worker holds the feature's lease. */
  leaseLive: (f: Feature) => boolean;
  /**
   * Whether an agent can run for a feature with what is connected
   * (engine/agents.ts `capabilityGate`). Left out = every agent runs.
   */
  gate?: (agent: string, feature: Feature) => CapabilityGate;
}

/** The lifecycle of a config, for callers that have the config in hand. */
export function lifecycleFor(cfg: Pick<SwarmConfig, "workflow">): Lifecycle {
  return lifecycleOfConfig(cfg);
}

/**
 * One row per feature. `nextAgent` is set only for a feature in an
 * agent-owned stage that nobody is working; human gates, waits, terminal
 * stages and leased features get null with the reason. `cleared` = triggers
 * consumed. A feature in a stage the workflow does not have is never
 * dispatched and never dropped: its row says so.
 */
export function computeNext(input: NextInput): { rows: NextRow[]; cleared: string[] } {
  const lc = input.lifecycle;
  const agents = input.agents ?? stageAgentMap(lc);
  const triggered = new Set(input.triggered ?? []);
  const rows: NextRow[] = [];
  const cleared: string[] = [];

  for (const f of input.features) {
    const def = stageOf(lc, f.stage);
    const wasTriggered = triggered.has(f.key);
    if (!def) {
      rows.push({ key: f.key, stage: f.stage, nextAgent: null, reason: orphanedReason(f.stage), orphaned: true });
      if (wasTriggered) cleared.push(f.key);
      continue;
    }
    // Only an agent stage has an agent, whatever else the definition says.
    const agent = def.kind === "agent" ? agents[f.stage] : undefined;

    if (agent && input.leaseLive(f)) {
      // Someone is already working this step; dispatching again would duplicate it.
      rows.push({
        key: f.key,
        stage: f.stage,
        nextAgent: null,
        reason: `in progress: ${f.lease!.agent} (run ${f.lease!.runId ?? "interactive"})`,
      });
      continue;
    }

    const gate = agent ? input.gate?.(agent, f) : undefined;
    if (agent && gate && gate.action !== "run") {
      // The agent's required capabilities are not connected: never dispatched. Skip the stage or wait for a connector, per its policy.
      const skipTo = gate.action === "skip" ? skipTarget(lc, f.stage) : undefined;
      rows.push({
        key: f.key,
        stage: f.stage,
        nextAgent: null,
        reason: gate.action === "skip" && !skipTo ? `${gate.reason} — stage ${f.stage} cannot be skipped; ${connectHintOf(gate.missing)}` : gate.reason,
        missing: gate.missing,
        ...(skipTo ? { skipTo } : {}),
      });
      // The trigger is kept: it takes effect once the capability is connected.
      continue;
    }

    if (agent) {
      rows.push({
        key: f.key,
        stage: f.stage,
        nextAgent: agent,
        reason: wasTriggered ? `triggered; ${f.stage} -> ${agent}` : `${f.stage} -> ${agent}`,
      });
    } else if (def.kind === "agent" && skipTarget(lc, f.stage)) {
      // A stage that may be skipped and has no agent (workflow.stages: agent ""): the installation does without that step.
      rows.push({ key: f.key, stage: f.stage, nextAgent: null, reason: `skipped: no agent is configured for stage ${f.stage} (workflow.stages)`, skipTo: skipTarget(lc, f.stage) });
    } else if (def.kind === "wait" && def.until === "pr-merged" && def.next && pullRequestsMerged(f.work)) {
      // What the stage waited for has happened: the engine moves the feature on.
      rows.push({ key: f.key, stage: f.stage, nextAgent: null, reason: `every pull request is merged (${f.work.filter((w) => w.prUrl).map((w) => w.prUrl).join(", ")})`, skipTo: def.next });
    } else {
      // Blocked-by-human, waiting or terminal stage: never overridden by a trigger.
      rows.push({ key: f.key, stage: f.stage, nextAgent: null, reason: blockedReason(f.stage, lc) });
    }
    // A trigger is consumed either way; on a human-gated stage it is meaningless.
    if (wasTriggered) cleared.push(f.key);
  }
  return { rows, cleared };
}
