/**
 * Config migration: version 3 → version 4.
 *
 * Up to version 3 the lifecycle was one fixed list of stages; the config
 * could only say which agent worked each agent-owned stage
 * (`workflow.stages.<stage>.agent`, "" = none) and carried a switch,
 * `gateAfterAnalysis`, that the engine never read. In version 4 the lifecycle
 * is data: `workflow.stages` is the ordered list of stage definitions, and
 * `workflow.template` names the built-in template it was taken from.
 *
 * A version-3 installation ran the lifecycle that is now the template
 * "full", so its profile gets exactly those stages written out, each with
 * the agent the file gave it, as the template "full" (a template is the shape
 * of the lifecycle; which agent works a stage is the installation's choice):
 * nothing it did changes. (A new installation
 * starts on a smaller template.) `gateAfterAnalysis` is dropped: the approval
 * gate is a stage of the list now.
 *
 * The stage list below is the version-3 lifecycle as it was, frozen here: a
 * later change to the built-in templates does not change what a version-3
 * file migrates to.
 *
 * Pure, Node built-ins only, no imports from the rest of the engine.
 */

const isObject = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The lifecycle of version 3, in the version-4 shape. */
export const V3_LIFECYCLE: ReadonlyArray<Record<string, unknown>> = [
  { id: "discovered", label: "Discovered", kind: "agent", agent: "feature-analyst", next: "analyzing", artefact: "issue" },
  { id: "analyzing", label: "Analyzing", kind: "agent", agent: "feature-analyst", next: "awaiting_approval", recoverable: true, status: "In Progress", artefact: "analysis" },
  { id: "awaiting_answers", label: "Awaiting answers", kind: "question", back: "analyzing", artefact: "answers" },
  { id: "awaiting_approval", label: "Awaiting approval", kind: "gate", next: "implementing", back: "analyzing", artefact: "approved analysis" },
  { id: "implementing", label: "Implementing", kind: "agent", agent: "feature-implementer", next: "review", recoverable: true, status: "In Progress", artefact: "diff" },
  { id: "review", label: "Code review", kind: "agent", agent: "code-reviewer", next: "verifying", back: "implementing", onMissing: "skip", artefact: "review verdict" },
  { id: "verifying", label: "Testing branch", kind: "agent", agent: "testing-agent", next: "in_review", back: "implementing", onMissing: "skip", artefact: "test report" },
  { id: "in_review", label: "PR review", kind: "agent", agent: "pr-manager", next: "testing", back: "implementing", until: "pr-merged", status: "In Review", artefact: "merged change" },
  { id: "testing", label: "Testing", kind: "agent", agent: "release-tester", next: "awaiting_test_signoff", back: "implementing", artefact: "test results" },
  { id: "awaiting_test_signoff", label: "Awaiting test sign-off", kind: "wait", until: "signoff", next: "analyzing_metrics", back: "implementing", artefact: "sign-off" },
  { id: "analyzing_metrics", label: "Analyzing metrics", kind: "agent", agent: "metrics-analyst", next: "done", onMissing: "skip", artefact: "metrics" },
];

export interface V3MigrationOptions {
  /** The layer is the profile (the description of the install): it gets the lifecycle written out. */
  profile?: boolean;
  /** For the local layer: the version-3 `workflow.stages` of the profile, which the local file's entries were laid over. */
  baseStages?: unknown;
  notes?: string[];
}

/** The version-3 lifecycle with the agents a version-3 `workflow.stages` map gave its stages. */
function lifecycleWith(...maps: unknown[]): { stages: Array<Record<string, unknown>>; changed: string[] } {
  const stages = V3_LIFECYCLE.map((s) => ({ ...s }));
  const changed: string[] = [];
  for (const map of maps) {
    if (!isObject(map)) continue;
    for (const s of stages) {
      const entry = map[s.id as string];
      if (s.kind !== "agent" || !isObject(entry) || typeof entry.agent !== "string") continue;
      if (entry.agent !== s.agent && !changed.includes(s.id as string)) changed.push(s.id as string);
      s.agent = entry.agent;
    }
  }
  return { stages, changed: changed.filter((id) => stages.find((s) => s.id === id)!.agent !== V3_LIFECYCLE.find((s) => s.id === id)!.agent) };
}

/** One version-3 file (profile or local layer) in the version-4 shape. Returns a new object. */
export function migrateV3Layer(v3: Record<string, any>, opts: V3MigrationOptions = {}): Record<string, any> {
  const out: Record<string, any> = JSON.parse(JSON.stringify(v3));
  if (out.version !== undefined) out.version = 4;
  const hadGateSwitch = Object.prototype.hasOwnProperty.call(out, "gateAfterAnalysis");
  const gateOff = out.gateAfterAnalysis === false;
  delete out.gateAfterAnalysis;

  const own = isObject(out.workflow) ? out.workflow.stages : undefined;
  if (opts.profile) {
    const { stages, changed } = lifecycleWith(own);
    out.workflow = { ...(isObject(out.workflow) ? out.workflow : {}), template: "full", stages };
    opts.notes?.push(
      `the lifecycle is configurable now (Settings → Workflow): this installation keeps the one it had, written out as workflow.stages (the template "full"${changed.length ? `, with the agents this file set for ${changed.join(", ")}` : ""}) — a new installation starts on a smaller one`,
    );
    if (hadGateSwitch) {
      opts.notes?.push(
        gateOff
          ? "gateAfterAnalysis was false, but that switch was never enforced: the analysis still waited for your approval. It is removed; the approval gate is the stage 'awaiting_approval' of the workflow — remove that stage in Settings → Workflow to do without it"
          : "gateAfterAnalysis is removed: the approval gate is the stage 'awaiting_approval' of the workflow",
      );
    }
  } else if (isObject(own)) {
    // A local file that set agents: the list replaces the profile's as a whole, so it carries the profile's agents too.
    const { stages } = lifecycleWith(opts.baseStages, own);
    out.workflow = { ...out.workflow, template: "full", stages };
  }
  return out;
}

/** Whether a layer without a version carries something only version 3 (or earlier) had. */
export function hasV3Shape(layer: Record<string, any> | undefined): boolean {
  if (!isObject(layer)) return false;
  return Object.prototype.hasOwnProperty.call(layer, "gateAfterAnalysis") || (isObject(layer.workflow) && isObject(layer.workflow.stages));
}
