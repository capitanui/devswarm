/**
 * The side panel of the workflow canvas: everything about what is selected,
 * editable. It opens where the run page has its inspector — at the right of
 * the canvas — and lies over it instead of taking room from it: the canvas
 * keeps its whole width for reading and nothing moves when a box is
 * selected (the canvas brings that box into sight beside the panel). On a
 * narrow screen it is a sheet from the bottom.
 *
 *   a stage        its name, id, kind, agent, where it hands on to and sends
 *                  work back to, its limits, its tracker status; and from
 *                  automation, how its agent is started or who decides
 *                  there (the same form as the Automations panel, with the
 *                  same confirmation before anything acts outside)
 *   a connection   what it means, where it leads; point it elsewhere, take
 *                  it away where the stage may do without, put a step on it
 *   a fixed stage  its name and tracker status, and what leads to it
 *   an automation  the rule of an agent, a job or a decision that is not a
 *                  stage
 *
 * Every field the list view has is here. Edits of the definition go to the
 * page as a new stage list (`onStages`, made by workflowModel.ts) and are
 * saved with the form; an automation rule is saved by its own button, as it
 * is everywhere else.
 */
import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import type { StageKind } from "../work/workflow";
import { AutomationPanel, type AutomationState } from "./Automation";
import { Check, Field, StageIdField, type Toast } from "./bits";
import type { WorkflowEditorMeta } from "./WorkflowEditor";
import { edgeWords, kindWords, readSelection, waitsOf } from "./workflowGraph";
import {
  INSERT_KINDS,
  earlierSlot,
  indexOfStage,
  laterSlot,
  leads,
  patchStage,
  predecessors,
  removable,
  renameProblem,
  renameStage,
  retarget,
  runsTestRounds,
  sendBacksTo,
  sendsBack,
  takes,
  testRoundsValue,
  withKind,
  type FlowSlot,
  type InsertKind,
  type Problem,
  type StageDraft,
  type StatusTarget,
} from "./workflowModel";

export interface WorkflowPanelProps {
  selection: string | null;
  stages: StageDraft[];
  meta: WorkflowEditorMeta;
  problems: readonly Problem[];
  /** The stages as they are stored: automation can be set for a stage once it is. */
  saved: readonly StageDraft[];
  automation: AutomationState;
  /** The tracker status map in effect, and the stages it can hold an entry for. */
  statusMap: Readonly<Record<string, StatusTarget>>;
  mappable: readonly string[];
  /** The work items in each stage. */
  items: Readonly<Record<string, readonly string[]>>;
  agentName(id: string): string;
  /** A new stage list; `tag` joins the letters of one field into one step of the history; `select` follows a renamed stage. */
  onStages(next: StageDraft[], tag?: string, select?: string | null): void;
  onStatus(stage: string, status: string, transition: string): void;
  onSelect(select: string | null): void;
  onInsert(at: FlowSlot, kind: InsertKind): void;
  onRemove(stageId: string): void;
  onShift(stageId: string, by: -1 | 1): void;
  onClose(): void;
  onToast: Toast;
  /** The panel's own element: the page moves the focus here when the keyboard opens it. */
  root?: RefObject<HTMLElement>;
  busy?: boolean;
}

const KIND_TEXT: Record<StageKind, string> = {
  agent: "Agent works it",
  gate: "Gate: you approve or reject",
  question: "Questions: waits for your answers",
  wait: "Wait: for something outside",
  terminal: "Fixed end (rename / tracker status)",
};
const INSERT_TEXT: Record<InsertKind, string> = { agent: "Agent", gate: "Approval gate", question: "Questions", wait: "Wait" };
const UNTIL_TEXT: Record<string, string> = { "pr-merged": "Pull requests merged", signoff: "Your sign-off" };
const MISSING_TEXT: Record<string, string> = { block: "Wait for me", skip: "Skip the stage" };

const targetStatus = (t: StatusTarget | undefined) => (typeof t === "string" ? t : (t?.status ?? ""));
const targetTransition = (t: StatusTarget | undefined) => (typeof t === "string" ? "" : (t?.transition ?? ""));
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Head({ kicker, title, onClose, children }: { kicker: string; title: string; onClose(): void; children?: ReactNode }) {
  return (
    <header className="wfp-head">
      <div className="wfp-head-text">
        <span className="wfp-kicker">{kicker}</span>
        <h3 className="wfp-title">{title}</h3>
      </div>
      <button type="button" className="btn btn-sm btn-ghost" aria-label="Close the settings of this selection" onClick={onClose}>
        Close
      </button>
      {children}
    </header>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="wfp-sec">
      <h4 className="wfp-sec-title">{title}</h4>
      {children}
    </section>
  );
}

function Problems({ list }: { list: readonly Problem[] }) {
  const errors = list.filter((p) => p.severity === "error");
  const warnings = list.filter((p) => p.severity === "warning");
  if (!list.length) return null;
  return (
    <>
      {errors.length > 0 && (
        <ul className="wfe-errors" role="alert">
          {errors.map((p) => (
            <li key={p.message}>{p.message}</li>
          ))}
        </ul>
      )}
      {warnings.length > 0 && (
        <ul className="wfp-warnings">
          {warnings.map((p) => (
            <li key={p.message}>{p.message}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** "Add a step …": the kinds as a choice; choosing one adds it. */
function AddStep({ label, onAdd, kinds = INSERT_KINDS, disabled }: { label: string; onAdd(kind: InsertKind): void; kinds?: readonly InsertKind[]; disabled?: boolean }) {
  return (
    <select
      className="select wfp-add"
      aria-label={label}
      value=""
      disabled={disabled}
      onChange={(e) => {
        if (e.target.value) onAdd(e.target.value as InsertKind);
      }}
    >
      <option value="">{label}…</option>
      {kinds.map((k) => (
        <option key={k} value={k}>
          {INSERT_TEXT[k]}
        </option>
      ))}
    </select>
  );
}

export function WorkflowPanel(props: WorkflowPanelProps) {
  const { selection, stages, onClose, root } = props;
  const sel = readSelection(selection);
  const own = useRef<HTMLElement>(null);
  const ref = (root ?? own) as RefObject<HTMLElement>;
  // Escape closes the panel from anywhere inside it — not from a field whose own Escape means something (a list being chosen from).
  useEffect(() => {
    const el = ref.current;
    if (!el || !sel) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.stopPropagation();
      onClose();
    };
    el.addEventListener("keydown", h);
    return () => el.removeEventListener("keydown", h);
  });

  let body: ReactNode;
  let label = "Step settings";
  if (sel?.kind === "stage" && indexOfStage(stages, sel.id) >= 0) {
    body = <StagePanel {...props} index={indexOfStage(stages, sel.id)} />;
    label = `Settings of ${stages[indexOfStage(stages, sel.id)].label || sel.id}`;
  } else if (sel?.kind === "edge" && indexOfStage(stages, sel.id) >= 0) {
    body = <EdgePanel {...props} index={indexOfStage(stages, sel.id)} field={sel.field} />;
    label = "Settings of the connection";
  } else if (sel?.kind === "end") {
    body = <EndPanel {...props} id={sel.id} />;
    label = `Settings of ${sel.id}`;
  } else if (sel?.kind === "auto" && props.automation.view) {
    const view = props.automation.view;
    const title = view.decisions.find((d) => d.id === sel.id)?.title ?? view.startables.find((s) => s.id === sel.id)?.title ?? sel.id;
    const kind = view.decisions.some((d) => d.id === sel.id) ? "Decision" : (view.startables.find((s) => s.id === sel.id)?.kind ?? "rule");
    body = (
      <>
        <Head kicker={`Automation · ${kind}`} title={title} onClose={onClose} />
        <div className="wfp-body">
          <AutomationPanel key={sel.id} inline view={view} target={sel.id} onClose={onClose} reload={props.automation.reload} onToast={props.onToast} />
        </div>
      </>
    );
    label = `Automation of ${title}`;
  } else body = null;

  // With nothing selected it is in the page and takes no room: it lies over the canvas when it opens, so nothing moves.
  return (
    <aside className={`wfp${body ? " is-open" : ""}`} ref={ref} tabIndex={-1} aria-label={label} data-selection={selection ?? ""} hidden={!body}>
      {body}
    </aside>
  );
}

/** What a stage can lead to: the other stages, then the fixed ends. */
function targetsOf(stages: readonly StageDraft[], meta: WorkflowEditorMeta, self: string): Array<{ id: string; label: string }> {
  return [...stages.filter((s) => s.kind !== "terminal" && s.id !== self).map((s) => ({ id: s.id, label: s.label || s.id })), ...meta.terminalStages.map((id) => ({ id, label: stages.find((s) => s.kind === "terminal" && s.id === id)?.label || meta.fixedStages.find((f) => f.id === id)?.label || id }))];
}

function TargetSelect({ stages, meta, stage, field, label, none, onChange, disabled }: { stages: readonly StageDraft[]; meta: WorkflowEditorMeta; stage: StageDraft; field: "next" | "back"; label: string; none: string; onChange(to: string | undefined): void; disabled?: boolean }) {
  const targets = targetsOf(stages, meta, stage.id);
  const value = stage[field] ?? "";
  return (
    <select className="select" aria-label={`${label} — ${stage.label || stage.id}`} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value || undefined)}>
      <option value="">{none}</option>
      {[...targets, ...(value && !targets.some((t) => t.id === value) ? [{ id: value, label: `${value} (not a stage)` }] : [])].map((t) => (
        <option key={t.id} value={t.id}>
          {t.label}
        </option>
      ))}
    </select>
  );
}

const nextLabel = (s: StageDraft) => (s.kind === "gate" ? "Approved → Goes To" : s.kind === "wait" ? "Then Goes To" : "Hands On To");
const backLabel = (s: StageDraft) => (s.kind === "gate" || s.kind === "wait" ? "Rejected → Back To" : s.kind === "question" ? "Answered → Back To" : "Sends Work Back To");
const backNone = (s: StageDraft) => (s.kind === "question" ? "The stage that asked" : s.kind === "agent" ? "Nowhere (blocks instead)" : "Choose a stage…");

function StagePanel(props: WorkflowPanelProps & { index: number }) {
  const { stages, meta, index, problems, saved, automation, statusMap, mappable, items, onStages, onStatus, onSelect, onInsert, onRemove, onShift, onClose, onToast, busy } = props;
  const s = stages[index];
  const name = s.label || s.id || `stage ${index + 1}`;
  const set = (patch: Partial<StageDraft>, tag?: string) => onStages(patchStage(stages, index, patch), tag ? `${tag}:${index}` : undefined);
  const agentOptions = [...new Set([...meta.agents, s.agent ?? ""].filter(Boolean))];
  const here = items[s.id]?.length ?? 0;
  const stored = saved.find((x) => x.id === s.id);
  const renamed = !stored && saved.length > 0;
  const waits = waitsOf(s);
  // Automation is kept under the stage's id: it can be set once the stage is stored as what it is here.
  const ruleTarget = s.kind === "agent" && s.agent ? `stage:${s.id}` : waits === "gate" || waits === "signoff" ? `${waits}:${s.id}` : null;
  const view = automation.view;
  const ruleReady = !!ruleTarget && !!view && !!stored && stored.kind === s.kind && (ruleTarget.startsWith("stage:") ? !!stored.agent : view.decisions.some((d) => d.id === ruleTarget));
  const kinds = meta.kinds.filter((k) => k !== "terminal" || s.kind === "terminal");
  const mine = problems.filter((p) => p.index === index);

  return (
    <>
      <Head kicker={`Stage ${index + 1} · ${kindWords(s.kind)}`} title={name} onClose={onClose}>
        <div className="wfp-actions" role="toolbar" aria-label={`Change where ${name} is`}>
          <button type="button" className="btn btn-sm btn-ghost" disabled={busy || !earlierSlot(stages, s.id)} onClick={() => onShift(s.id, -1)} title="Alt + Left on the canvas">
            Move Earlier
          </button>
          <button type="button" className="btn btn-sm btn-ghost" disabled={busy || !laterSlot(stages, s.id)} onClick={() => onShift(s.id, 1)} title="Alt + Right on the canvas">
            Move Later
          </button>
          <AddStep label="Add A Step After" disabled={busy} kinds={leads(s) ? INSERT_KINDS : (["question"] as const)} onAdd={(kind) => onInsert({ from: s.id, to: leads(s) && s.next ? s.next : null }, kind)} />
          <button type="button" className="btn btn-sm btn-ghost btn-danger" disabled={busy} onClick={() => onRemove(s.id)} title="Delete on the canvas">
            Remove
          </button>
        </div>
      </Head>
      <div className="wfp-body">
        <Problems list={mine} />
        <Section title="The Step">
          <Field label="Name" hint="What the stage is called on the board and everywhere else.">
            <input className="input st-input" aria-label={`Name of stage ${index + 1}`} value={s.label} onChange={(e) => set({ label: e.target.value }, "label")} />
          </Field>
          <Field
            label="Id"
            hint={
              <>
                What records, the tracker status map and automation rules know the stage by. Changing it — when you leave the field, or with Enter: the connections of other stages and its tracker status follow.{" "}
                {here > 0 && (
                  <strong>
                    {plural(here, "work item is", "work items are")} in this stage now ({items[s.id].slice(0, 4).join(", ")}
                    {here > 4 ? ", …" : ""}): after a save {here === 1 ? "it is" : "they are"} in a stage the workflow no longer has, until you move {here === 1 ? "it" : "them"}.{" "}
                  </strong>
                )}
                How it is started and who decides there are kept under the id: under a new id they start again from the default.
                {renamed && " This id is not stored yet."}
              </>
            }
          >
            <StageIdField value={s.id} label={`Id of stage ${index + 1}`} disabled={busy} problem={(id) => renameProblem(stages, index, id, meta.fixedStages.map((f) => f.id))} onCommit={(id) => onStages(renameStage(stages, index, id), undefined, `stage:${id}`)} />
          </Field>
          <Field label="Kind">
            <select className="select" aria-label={`Kind of ${name}`} value={s.kind} onChange={(e) => onStages(stages.map((x, j) => (j === index ? withKind(x, e.target.value as StageKind, stages) : x)))}>
              {kinds.map((k) => (
                <option key={k} value={k}>
                  {KIND_TEXT[k] ?? k}
                </option>
              ))}
            </select>
          </Field>
          {takes(s.kind, "agent") && (
            <Field label="Agent" hint="The agents that have a definition: the core's and those of the packs that are on.">
              <select className="select" aria-label={`Agent for ${name}`} value={s.agent ?? ""} onChange={(e) => set({ agent: e.target.value })}>
                <option value="">No agent</option>
                {agentOptions.map((a) => (
                  <option key={a} value={a}>
                    {a}
                    {meta.agents.length > 0 && !meta.agents.includes(a) ? " (no definition)" : ""}
                  </option>
                ))}
              </select>
            </Field>
          )}
          {s.kind === "wait" && (
            <Field label="Waits For">
              <select className="select" aria-label={`What ${name} waits for`} value={s.until ?? ""} onChange={(e) => set({ until: e.target.value, ...(e.target.value === "pr-merged" ? { back: undefined } : {}) })}>
                {meta.waitConditions.map((u) => (
                  <option key={u} value={u}>
                    {UNTIL_TEXT[u] ?? u}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </Section>

        {(takes(s.kind, "next") || sendsBack(s)) && (
          <Section title="Where It Leads">
            {takes(s.kind, "next") && (
              <Field label={nextLabel(s)}>
                <TargetSelect stages={stages} meta={meta} stage={s} field="next" label={nextLabel(s)} none="Choose a stage…" onChange={(to) => set({ next: to })} />
              </Field>
            )}
            {sendsBack(s) && (
              <Field label={backLabel(s)}>
                <TargetSelect stages={stages} meta={meta} stage={s} field="back" label={backLabel(s)} none={backNone(s)} onChange={(to) => set({ back: to })} />
              </Field>
            )}
          </Section>
        )}

        {s.kind === "agent" && (
          <Section title="Limits">
            <Field label="When The Agent Cannot Run" hint="Its required connectors are missing, or the stage has no agent.">
              <select className="select" aria-label={`When the agent of ${name} cannot run`} value={s.onMissing ?? "block"} onChange={(e) => set({ onMissing: e.target.value === "block" ? undefined : e.target.value })}>
                {meta.missingPolicies.map((p) => (
                  <option key={p} value={p}>
                    {MISSING_TEXT[p] ?? p}
                  </option>
                ))}
              </select>
            </Field>
            <div className="wfp-pair">
              <Field label="Send-Backs Allowed" hint="Then the item is blocked for you.">
                <input className="input st-input" type="number" min={0} placeholder="no limit" aria-label={`How many times ${name} may send work back`} value={s.retries ?? ""} onChange={(e) => set({ retries: e.target.value === "" ? undefined : Number(e.target.value) }, "retries")} />
              </Field>
              <Field label="Cost Cap (USD)" hint="Of one run of the stage.">
                <input className="input st-input" type="number" min={0} step="0.5" placeholder="the agent's" aria-label={`Cost cap of a run in ${name}`} value={s.budgetUsd ?? ""} onChange={(e) => set({ budgetUsd: e.target.value === "" ? undefined : Number(e.target.value) }, "budget")} />
              </Field>
            </div>
            <div className="wfe-checks">
              <Check checked={s.recoverable === true} onChange={(v) => set({ recoverable: v ? true : undefined })}>
                Resume an interrupted run
              </Check>
              <Check checked={runsTestRounds(s, meta.testAgent)} onChange={(v) => set({ testRounds: testRoundsValue(s, v, meta.testAgent) })}>
                Its work is test rounds (a round's verdict moves the item)
              </Check>
              <Check checked={s.until === "pr-merged"} onChange={(v) => set({ until: v ? "pr-merged" : undefined })}>
                Holds the item while its pull requests are open
              </Check>
            </div>
          </Section>
        )}

        {mappable.includes(s.id) && <StatusFields id={s.id} name={name} map={statusMap} onStatus={onStatus} />}

        {ruleTarget && (
          <Section title={ruleTarget.startsWith("stage:") ? "How Its Agent Is Started" : "Who Decides Here"}>
            {ruleReady && view ? (
              <AutomationPanel key={ruleTarget} inline view={view} target={ruleTarget} onClose={onClose} reload={automation.reload} onToast={onToast} />
            ) : (
              <p className="st-hint">{view ? "Save the workflow first: automation is kept for a stage that is stored. Then how it is started, its limits and who decides can be set here." : "Automation is not loaded."}</p>
            )}
          </Section>
        )}
        {waits === "question" && (
          <Section title="Who Decides Here">
            <p className="st-hint">You: an answer is knowledge only you have. Agents send a work item here when they have a question that blocks them.</p>
          </Section>
        )}

        <Section title="Connections">
          <ul className="wfp-links">
            {predecessors(stages, s.id).map((p) => (
              <li key={`p:${p.id}`}>
                <button type="button" className="link-btn" onClick={() => onSelect(`edge:${p.id}:next`)}>
                  {p.label || p.id} hands on to it
                </button>
              </li>
            ))}
            {sendBacksTo(stages, s.id).map((p) => (
              <li key={`b:${p.id}`}>
                <button type="button" className="link-btn" onClick={() => onSelect(`edge:${p.id}:back`)}>
                  {p.label || p.id} sends work back to it
                </button>
              </li>
            ))}
            {predecessors(stages, s.id).length + sendBacksTo(stages, s.id).length === 0 && <li className="st-hint">{index === 0 ? "Work enters the lifecycle here." : s.kind === "question" ? "Agents send work here when they have questions." : "Nothing leads here."}</li>}
          </ul>
        </Section>
      </div>
    </>
  );
}

function StatusFields({ id, name, map, onStatus }: { id: string; name: string; map: Readonly<Record<string, StatusTarget>>; onStatus(stage: string, status: string, transition: string): void }) {
  return (
    <Section title="Tracker Status">
      <div className="wfp-pair">
        <Field label="Set Status" hint="When a work item enters the stage. Empty leaves the issue alone.">
          <input className="input st-input" aria-label={`Tracker status for ${name}`} value={targetStatus(map[id])} onChange={(e) => onStatus(id, e.target.value, targetTransition(map[id]))} />
        </Field>
        <Field label="Or Run Transition" hint="For a tracker that moves issues by named transitions.">
          <input className="input st-input" aria-label={`Tracker transition for ${name}`} value={targetTransition(map[id])} onChange={(e) => onStatus(id, targetStatus(map[id]), e.target.value)} />
        </Field>
      </div>
    </Section>
  );
}

function EdgePanel(props: WorkflowPanelProps & { index: number; field: "next" | "back" }) {
  const { stages, meta, index, field, problems, onStages, onSelect, onInsert, onClose, busy } = props;
  const s = stages[index];
  const to = s[field];
  const all = targetsOf(stages, meta, s.id);
  const targetName = all.find((t) => t.id === to)?.label ?? to ?? "nothing";
  const mine = problems.filter((p) => p.index === index && p.edge === field);
  const label = field === "next" ? nextLabel(s) : backLabel(s);
  return (
    <>
      <Head kicker={field === "next" ? "Connection · hands on" : s.kind === "question" ? "Connection · answers" : s.kind === "agent" ? "Connection · sends back" : "Connection · rejection"} title={`${s.label || s.id} → ${targetName}`} onClose={onClose} />
      <div className="wfp-body">
        <Problems list={mine} />
        <Section title="What It Means">
          <p className="wfp-words">{to ? `${edgeWords(s, field, targetName)}.` : "This connection leads nowhere yet."}</p>
          <p className="st-hint">
            {field === "next"
              ? "The line a work item follows when the stage is done with it."
              : s.kind === "question"
                ? "Without it, the work item returns to whichever stage asked."
                : s.kind === "agent"
                  ? "Without it, a failure blocks the work item for you instead of sending it back."
                  : "A gate and a sign-off need somewhere for a “no” to lead."}
          </p>
        </Section>
        <Section title="Point It Elsewhere">
          <Field label={label}>
            <TargetSelect stages={stages} meta={meta} stage={s} field={field} label={label} none={field === "next" ? "Choose a stage…" : backNone(s)} disabled={busy} onChange={(next) => onStages(retarget(stages, s.id, field, next), undefined, next || field === "next" ? `edge:${s.id}:${field}` : `stage:${s.id}`)} />
          </Field>
          <div className="wfp-actions">
            {field === "next" && <AddStep label="Add A Step Here" disabled={busy} onAdd={(kind) => onInsert({ from: s.id, to: to ?? null }, kind)} />}
            {removable(s, field) ? (
              <button type="button" className="btn btn-sm btn-ghost btn-danger" disabled={busy} onClick={() => onStages(retarget(stages, s.id, field, undefined), undefined, `stage:${s.id}`)}>
                Remove Connection
              </button>
            ) : (
              <span className="st-hint">{field === "next" ? "A stage always hands on to something: point it elsewhere, or remove the stage." : "A gate needs this connection: point it elsewhere."}</span>
            )}
          </div>
        </Section>
        <Section title="Its Ends">
          <ul className="wfp-links">
            <li>
              <button type="button" className="link-btn" onClick={() => onSelect(`stage:${s.id}`)}>
                From: {s.label || s.id}
              </button>
            </li>
            {to && (
              <li>
                <button type="button" className="link-btn" onClick={() => onSelect(stages.some((x) => x.id === to && x.kind !== "terminal") ? `stage:${to}` : `end:${to}`)}>
                  To: {targetName}
                </button>
              </li>
            )}
          </ul>
        </Section>
      </div>
    </>
  );
}

function EndPanel(props: WorkflowPanelProps & { id: string }) {
  const { stages, meta, id, statusMap, mappable, items, onStages, onStatus, onSelect, onClose } = props;
  const own = stages.findIndex((s) => s.kind === "terminal" && s.id === id);
  const builtIn = meta.fixedStages.find((f) => f.id === id)?.label ?? id;
  const label = own >= 0 ? stages[own].label : builtIn;
  const renameable = meta.terminalStages.includes(id);
  const leadsHere = stages.filter((s) => s.kind !== "terminal" && (s.next === id || s.back === id));
  const here = items[id]?.length ?? 0;
  const rename = (text: string) => {
    if (own >= 0) onStages(patchStage(stages, own, { label: text }), `end:${id}`);
    else onStages([...stages, { id, label: text, kind: "terminal" }], `end:${id}`);
  };
  return (
    <>
      <Head kicker="Fixed stage" title={label || builtIn} onClose={onClose} />
      <div className="wfp-body">
        <p className="st-hint">
          {id === "done"
            ? "Where the lifecycle ends. Every workflow has it: it cannot be removed, and the last stage of the flow has to hand on to it."
            : "Part of every workflow: it cannot be removed. A work item gets here off the flow — when it is canceled, fails, is blocked for you, or has not started."}
          {here > 0 && ` ${plural(here, "work item is", "work items are")} here now.`}
        </p>
        {renameable ? (
          <Section title="The Stage">
            <Field label="Name" hint={`What it is called on the board. Its id stays ${id}.`}>
              <input className="input st-input" aria-label={`Name of ${id}`} value={label} onChange={(e) => rename(e.target.value)} />
            </Field>
            {own >= 0 && (
              <div className="wfp-actions">
                <button type="button" className="btn btn-sm btn-ghost" onClick={() => onStages(stages.filter((_, i) => i !== own))}>
                  Use The Built-In Name
                </button>
              </div>
            )}
          </Section>
        ) : (
          <p className="st-hint">Its name is fixed.</p>
        )}
        {mappable.includes(id) && <StatusFields id={id} name={label || id} map={statusMap} onStatus={onStatus} />}
        <Section title="What Leads Here">
          <ul className="wfp-links">
            {leadsHere.map((s) => (
              <li key={s.id}>
                <button type="button" className="link-btn" onClick={() => onSelect(`edge:${s.id}:${s.next === id ? "next" : "back"}`)}>
                  {s.label || s.id} {s.next === id ? "hands on to it" : "sends work back to it"}
                </button>
              </li>
            ))}
            {leadsHere.length === 0 && <li className="st-hint">No stage of the flow leads here.</li>}
          </ul>
        </Section>
      </div>
    </>
  );
}
