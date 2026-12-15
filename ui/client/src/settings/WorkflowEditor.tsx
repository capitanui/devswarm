/**
 * Settings → Workflow, the stage editor: start from a template, add, remove
 * and reorder stages, and for each stage choose its kind, the agent that
 * works it and where it leads. Every problem the server finds with the
 * definition is shown at the stage it belongs to (workflowModel.ts sorts
 * them); the diagram below shows the flow the definition makes.
 *
 * This is the "List" view of the definition. The canvas (WorkflowCanvas.tsx)
 * is the other: both edit the same draft through workflowModel.ts.
 */
import type { StageKind } from "../work/workflow";
import type { FieldError } from "./api";
import { Check, Group, StageIdField } from "./bits";
import { addStage, fromTemplate, patchStage, generalErrors, moveStage, removeStage, renameProblem, renameStage, runsTestRounds, stageErrors, takes, testRoundsValue, templateOf, withKind, type StageDraft, type TemplateInfo, type WorkflowDraft } from "./workflowModel";

export interface WorkflowEditorMeta {
  templates: TemplateInfo[];
  kinds: StageKind[];
  waitConditions: string[];
  missingPolicies: string[];
  fixedStages: Array<{ id: string; label: string }>;
  terminalStages: string[];
  agents: string[];
  /** The agent whose stages run test rounds without saying so. */
  testAgent?: string;
  /** Work items in a stage the stored workflow does not have, by that stage. */
  stranded?: Array<{ stage: string; keys: string[] }>;
  /** The work items in each stage, by stage: what removing or renaming a stage would leave without one. */
  stageItems?: Record<string, string[]>;
}

const KIND_TEXT: Record<StageKind, string> = {
  agent: "Agent works it",
  gate: "Gate: you approve or reject",
  question: "Questions: waits for your answers",
  wait: "Wait: for something outside",
  terminal: "Fixed end (rename / tracker status)",
};
const UNTIL_TEXT: Record<string, string> = { "pr-merged": "Pull requests merged", signoff: "Your sign-off" };
const MISSING_TEXT: Record<string, string> = { block: "Wait for me", skip: "Skip the stage" };

interface Props {
  value: WorkflowDraft;
  meta: WorkflowEditorMeta;
  /** The problems of the definition as it stands in the form (the server's check), and those of the last save. */
  errors: FieldError[];
  /** True while the definition in the form has not been checked yet. */
  checking: boolean;
  /** Only the template choice (the setup wizard): the stages are edited in Settings → Workflow. */
  templatesOnly?: boolean;
  onChange: (stages: StageDraft[]) => void;
  /** A template was chosen; left out, its stages replace those in the form at once. */
  onTemplate?: (template: TemplateInfo) => void;
}

export function WorkflowEditor({ value, meta, errors, checking, templatesOnly, onChange, onTemplate }: Props) {
  const stages = value.stages;
  const template = templateOf(stages, meta.templates);
  const set = (i: number, patch: Partial<StageDraft>) => onChange(patchStage(stages, i, patch));
  const general = generalErrors(errors);
  const fixedIds = meta.fixedStages.map((f) => f.id);
  /** What a stage can lead to: the other stages, then the fixed ends. */
  const targets = (self: string) => [...stages.filter((s) => s.kind !== "terminal" && s.id !== self).map((s) => ({ id: s.id, label: s.label || s.id })), ...meta.terminalStages.map((id) => ({ id, label: meta.fixedStages.find((f) => f.id === id)?.label ?? id }))];

  return (
    <>
      <Group title="Template" hint="Start from a built-in lifecycle, then change it below. Choosing one replaces the stages in the form; nothing is saved until you save.">
        <div className="wfe-templates" role="radiogroup" aria-label="Workflow template">
          {meta.templates.map((t) => (
            <label key={t.id} className={`wfe-template${template === t.id ? " is-on" : ""}`}>
              <input type="radio" name="workflow-template" checked={template === t.id} onChange={() => (onTemplate ? onTemplate(t) : onChange(fromTemplate(t)))} />
              <span className="wfe-template-title">{t.title}</span>
              <span className="st-hint">{t.description}</span>
            </label>
          ))}
          <div className={`wfe-template wfe-template-custom${template === "custom" ? " is-on" : ""}`} aria-live="polite">
            <span className="wfe-template-title">Custom</span>
            <span className="st-hint">{template === "custom" ? "The stages are your own lifecycle." : templatesOnly ? "Any template can be changed stage by stage later, in Settings → Workflow." : "Edit a stage below to make the lifecycle your own."}</span>
          </div>
        </div>
      </Group>
      {templatesOnly ? null : (

      <Group
        title="Stages"
        hint="The lifecycle, in order: a work item starts in the first stage. Each stage is worked by an agent, waits for you (a gate, questions, a sign-off) or waits for something outside. Done, Canceled, Failed, Blocked and Backlog are part of every workflow."
        actions={<span className="st-layer">{checking ? "Checking…" : errors.length ? `${errors.length} problem${errors.length === 1 ? "" : "s"}` : "Valid"}</span>}
      >
        {general.length > 0 && (
          <ul className="wfe-errors" role="alert">
            {general.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        )}
        <ol className="wfe-stages">
          {stages.map((s, i) => {
            const errs = stageErrors(errors, i);
            const agentOptions = [...new Set([...meta.agents, s.agent ?? ""].filter(Boolean))];
            const name = s.label || s.id || `stage ${i + 1}`;
            const select = (field: "next" | "back", labelText: string, none: string) => (
              <label className="wfe-field">
                <span className="st-label">{labelText}</span>
                <select className="select" aria-label={`${labelText} — ${name}`} value={s[field] ?? ""} onChange={(e) => set(i, { [field]: e.target.value || undefined })}>
                  <option value="">{none}</option>
                  {[...targets(s.id), ...(s[field] && !targets(s.id).some((t) => t.id === s[field]) ? [{ id: s[field] as string, label: `${s[field]} (not a stage)` }] : [])].map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
            );
            return (
              <li key={i} className={`wfe-stage${errs.length ? " is-error" : ""}`} data-stage={s.id}>
                <div className="wfe-stage-head">
                  <span className="wfe-order">{i + 1}</span>
                  <label className="wfe-field">
                    <span className="st-label">Name</span>
                    <input className="input st-input" aria-label={`Name of stage ${i + 1}`} value={s.label} onChange={(e) => set(i, { label: e.target.value })} />
                  </label>
                  <label className="wfe-field">
                    <span className="st-label">Id</span>
                    <StageIdField value={s.id} label={`Id of stage ${i + 1}`} problem={(id) => renameProblem(stages, i, id, fixedIds)} onCommit={(id) => onChange(renameStage(stages, i, id))} />
                  </label>
                  <label className="wfe-field">
                    <span className="st-label">Kind</span>
                    <select className="select" aria-label={`Kind of ${name}`} value={s.kind} onChange={(e) => onChange(stages.map((x, j) => (j === i ? withKind(x, e.target.value as StageKind, stages) : x)))}>
                      {meta.kinds.map((k) => (
                        <option key={k} value={k}>
                          {KIND_TEXT[k] ?? k}
                        </option>
                      ))}
                    </select>
                  </label>
                  <span className="st-spacer" />
                  <div className="wfe-actions">
                    <button type="button" className="btn btn-ghost btn-sm" aria-label={`Move ${name} up`} disabled={i === 0} onClick={() => onChange(moveStage(stages, i, -1))}>
                      ↑
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" aria-label={`Move ${name} down`} disabled={i === stages.length - 1} onClick={() => onChange(moveStage(stages, i, 1))}>
                      ↓
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" aria-label={`Add a stage after ${name}`} onClick={() => onChange(addStage(stages, i))}>
                      Add After
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm btn-danger" aria-label={`Remove ${name}`} onClick={() => onChange(removeStage(stages, i))}>
                      Remove
                    </button>
                  </div>
                </div>
                <div className="wfe-stage-body">
                  {takes(s.kind, "agent") && (
                    <label className="wfe-field">
                      <span className="st-label">Agent</span>
                      <select className="select" aria-label={`Agent for ${name}`} value={s.agent ?? ""} onChange={(e) => set(i, { agent: e.target.value })}>
                        <option value="">No agent</option>
                        {agentOptions.map((a) => (
                          <option key={a} value={a}>
                            {a}
                            {meta.agents.length > 0 && !meta.agents.includes(a) ? " (no definition)" : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {s.kind === "wait" && (
                    <label className="wfe-field">
                      <span className="st-label">Waits for</span>
                      <select className="select" aria-label={`What ${name} waits for`} value={s.until ?? ""} onChange={(e) => set(i, { until: e.target.value, ...(e.target.value === "pr-merged" ? { back: undefined } : {}) })}>
                        {meta.waitConditions.map((u) => (
                          <option key={u} value={u}>
                            {UNTIL_TEXT[u] ?? u}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {takes(s.kind, "next") && select("next", s.kind === "gate" ? "Approved → goes to" : s.kind === "wait" ? "Then goes to" : "Hands on to", "Choose a stage…")}
                  {takes(s.kind, "back") &&
                    !(s.kind === "wait" && s.until === "pr-merged") &&
                    select("back", s.kind === "gate" || s.kind === "wait" ? "Rejected → back to" : s.kind === "question" ? "Answered → back to" : "Sends work back to", s.kind === "question" ? "The stage that asked" : s.kind === "agent" ? "Nowhere (blocks instead)" : "Choose a stage…")}
                  {s.kind === "agent" && (
                    <>
                      <label className="wfe-field">
                        <span className="st-label">When the agent cannot run</span>
                        <select className="select" aria-label={`When the agent of ${name} cannot run`} value={s.onMissing ?? "block"} onChange={(e) => set(i, { onMissing: e.target.value === "block" ? undefined : e.target.value })}>
                          {meta.missingPolicies.map((p) => (
                            <option key={p} value={p}>
                              {MISSING_TEXT[p] ?? p}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="wfe-field wfe-field-narrow">
                        <span className="st-label">Send-backs allowed</span>
                        <input
                          className="input st-input"
                          type="number"
                          min={0}
                          placeholder="no limit"
                          aria-label={`How many times ${name} may send work back`}
                          value={s.retries ?? ""}
                          onChange={(e) => set(i, { retries: e.target.value === "" ? undefined : Number(e.target.value) })}
                        />
                      </label>
                      <label className="wfe-field wfe-field-narrow">
                        <span className="st-label">Cost cap (USD)</span>
                        <input
                          className="input st-input"
                          type="number"
                          min={0}
                          step="0.5"
                          placeholder="the agent's"
                          aria-label={`Cost cap of a run in ${name}`}
                          value={s.budgetUsd ?? ""}
                          onChange={(e) => set(i, { budgetUsd: e.target.value === "" ? undefined : Number(e.target.value) })}
                        />
                      </label>
                      <div className="wfe-checks">
                        <Check checked={s.recoverable === true} onChange={(v) => set(i, { recoverable: v ? true : undefined })}>
                          Resume an interrupted run
                        </Check>
                        <Check checked={runsTestRounds(s, meta.testAgent)} onChange={(v) => set(i, { testRounds: testRoundsValue(s, v, meta.testAgent) })}>
                          Its work is test rounds (a round's verdict moves the item)
                        </Check>
                        <Check checked={s.until === "pr-merged"} onChange={(v) => set(i, { until: v ? "pr-merged" : undefined })}>
                          Holds the item while its pull requests are open
                        </Check>
                      </div>
                    </>
                  )}
                </div>
                {errs.length > 0 && (
                  <ul className="wfe-errors" role="alert">
                    {errs.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ol>
        <button type="button" className="btn btn-sm st-add" onClick={() => onChange(addStage(stages, stages.length - 1))}>
          Add Stage
        </button>
      </Group>
      )}
    </>
  );
}
