/**
 * The decisions of the lifecycle a policy may make (./automation.ts):
 * approving a gate, signing off a test stage, claiming a backlog candidate.
 *
 * Each is made exactly as the person's button makes it — the same intent,
 * applied by the engine — with the rule named as who decided
 * (`automation:<rule>` in the item's history and log).
 */
import { randomUUID } from "node:crypto";

import { evaluateClaim, evaluateGate, evaluateSignoff, featureFacts, pendingGate, type DecisionPoint, type ItemRef } from "../../engine/automation.ts";
import type { Intent } from "../../engine/state.ts";
import type { AutomationRuntime, DecisionHandler } from "./automation.ts";

export interface LifecycleDecisionDeps {
  features(): Promise<any[]>;
  feature(key: string): Promise<any | null>;
  enqueue(intent: Intent, id: string): Promise<void>;
  /** Apply the queued intents now. */
  apply(): Promise<void>;
  /** The stages an agent works (for "in progress"). */
  workingStages(): string[];
  stageLabel(stage: string): string;
  /** Stop the lifecycle step running for a work item, if one is. */
  stopStep(key: string): Promise<void> | void;
  /** After a claim: push the assignment to the tracker (the write-back rule decides whether now). */
  afterClaim?(key: string): void;
}

const stageOfPoint = (point: DecisionPoint): string => point.id.slice(point.id.indexOf(":") + 1);
const itemOf = (f: any): ItemRef => ({ kind: "work-item", key: f.key, facts: { ...featureFacts(f), version: String(f.history?.length ?? 0) } });

function waitingHandler(d: LifecycleDecisionDeps, kind: "gate" | "signoff"): DecisionHandler {
  return {
    async candidates(point) {
      const stage = stageOfPoint(point);
      return (await d.features()).filter((f) => f.stage === stage && pendingGate(f)).map(itemOf);
    },
    async evaluate(point, item, rule) {
      const stage = stageOfPoint(point);
      const f = item.key ? await d.feature(item.key) : null;
      const what = `${kind === "gate" ? "approve" : "sign off"} ${item.key} in "${d.stageLabel(stage)}"`;
      if (!f) return { pass: false, what, conditions: [{ id: "exists", label: "the work item exists", value: "not found", ok: false }] };
      return { ...(kind === "gate" ? evaluateGate(f, stage, rule.policy) : evaluateSignoff(f, stage, rule.policy)), what };
    },
    async perform(point, item, rule) {
      const stage = stageOfPoint(point);
      const f = item.key ? await d.feature(item.key) : null;
      const gate = f ? pendingGate(f) : undefined;
      if (!f || !gate || f.stage !== stage) throw new Error(`${item.key} no longer waits in ${stage}`);
      await d.enqueue({ kind: "approve", key: f.key, gateId: gate.id, note: `${kind === "gate" ? "approved" : "signed off"} by automation rule ${rule.id}`, by: `automation:${rule.id}` }, randomUUID());
      await d.apply();
      const after = await d.feature(f.key);
      if (after?.stage === stage) throw new Error(`the engine did not move ${f.key} out of ${stage}`);
      return { what: `${kind === "gate" ? "approved" : "signed off"} ${f.key} in "${d.stageLabel(stage)}" → ${after ? d.stageLabel(after.stage) : "next stage"}` };
    },
    async undo(point, record) {
      const stage = stageOfPoint(point);
      const key = record.item?.key;
      if (!key) throw new Error("the record names no work item");
      await d.stopStep(key);
      await d.enqueue({ kind: "move", key, stage, note: `automatic ${kind === "gate" ? "approval" : "sign-off"} undone: back to ${d.stageLabel(stage)} for your decision`, by: `automation-undo:${record.rule}` }, randomUUID());
      await d.apply();
      const after = await d.feature(key);
      if (after?.stage !== stage) throw new Error(`${key} could not be moved back to ${d.stageLabel(stage)}${after ? ` (it is in ${d.stageLabel(after.stage)})` : ""} — a run may still hold it: stop it and move the item by hand`);
    },
  };
}

function claimHandler(d: LifecycleDecisionDeps): DecisionHandler {
  const inProgress = async (): Promise<number> => {
    const working = new Set(d.workingStages());
    return (await d.features()).filter((f) => working.has(f.stage)).length;
  };
  return {
    async candidates() {
      return (await d.features()).filter((f) => f.stage === "candidate" && !f.dismissed).map(itemOf);
    },
    async evaluate(_point, item, rule) {
      const f = item.key ? await d.feature(item.key) : null;
      const what = `claim ${item.key} from the team backlog`;
      if (!f) return { pass: false, what, conditions: [{ id: "exists", label: "the candidate exists", value: "not found", ok: false }] };
      return { ...evaluateClaim(f, rule.policy, await inProgress()), what };
    },
    async perform(_point, item, rule) {
      const f = item.key ? await d.feature(item.key) : null;
      if (!f || f.stage !== "candidate") throw new Error(`${item.key} is no longer a backlog candidate`);
      // The limit is read again here: several candidates may pass in one go.
      const ev = evaluateClaim(f, rule.policy, await inProgress());
      if (!ev.pass) throw new Error(ev.conditions.find((c) => !c.ok)?.label ?? "the policy no longer holds");
      await d.enqueue({ kind: "claim", key: f.key, by: `automation:${rule.id}` }, randomUUID());
      await d.apply();
      const after = await d.feature(f.key);
      if (!after || after.stage === "candidate") throw new Error(`the engine did not claim ${f.key}`);
      d.afterClaim?.(f.key);
      return { what: `claimed ${f.key} from the team backlog → ${d.stageLabel(after.stage)}` };
    },
  };
}

/** Register the lifecycle's decisions with the runtime. */
export function registerLifecycleDecisions(rt: AutomationRuntime, d: LifecycleDecisionDeps): void {
  rt.registerDecision("gate:", waitingHandler(d, "gate"));
  rt.registerDecision("signoff:", waitingHandler(d, "signoff"));
  rt.registerDecision("backlog.claim", claimHandler(d));
}
