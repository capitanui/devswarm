/**
 * Settings → Workflow, the canvas view: the bar above both views of the
 * definition (which view, the template, undo and redo, how the check
 * stands), and the canvas with its problems strip and its side panel.
 *
 * The canvas and the list are two views of one draft — the stage list the
 * section's form holds. This file turns what the person does on the canvas
 * into an edit of that list (workflowModel.ts) and hands the new list to
 * the section (`onStages`), which keeps the history and saves; it asks
 * first where a removal would leave work items in a stage the workflow no
 * longer has, or would cut what other stages send work back to.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { CanvasGlyph } from "../graph/CanvasTools";
import { useLayout } from "../graph/useCanvasView";
import type { AutomationState } from "./Automation";
import { laneGroups, stageMark } from "./automationModel";
import { Dialog, type Toast } from "./bits";
import { WorkflowCanvas } from "./WorkflowCanvas";
import type { WorkflowEditorMeta } from "./WorkflowEditor";
import { buildWorkflowGraph, fitWrap, keepSelection, readSelection, wrapFor, type WorkflowGraphInput } from "./workflowGraph";
import { WorkflowPanel } from "./WorkflowPanel";
import { indexOfStage, insertStage, moveStageTo, predecessors, removalImpact, removeStageById, shiftStage, type FlowSlot, type InsertKind, type Problem, type RemovalImpact, type StageDraft, type StatusTarget, type TemplateInfo } from "./workflowModel";

export type WorkflowViewMode = "canvas" | "list";

const VIEW_KEY = "swarm.workflow.view";
/** Below this width the list is the view the page opens in: a canvas needs room. */
export const CANVAS_MIN_WIDTH = 720;

/** The view the page opens in: the one chosen last in this browser, else the canvas where there is room for it. */
export function initialViewMode(width: number | undefined, stored: string | null | undefined): WorkflowViewMode {
  if (stored === "canvas" || stored === "list") return stored;
  return width !== undefined && width < CANVAS_MIN_WIDTH ? "list" : "canvas";
}

export function readViewMode(): WorkflowViewMode {
  if (typeof window === "undefined") return "canvas";
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(VIEW_KEY);
  } catch {
    /* storage is off: the width decides */
  }
  return initialViewMode(window.innerWidth, stored);
}

export function storeViewMode(mode: WorkflowViewMode): void {
  try {
    window.localStorage.setItem(VIEW_KEY, mode);
  } catch {
    /* storage is off: the choice lasts as long as the page */
  }
}

// ---------------------------------------------------------------------------
// The bar above both views
// ---------------------------------------------------------------------------

export interface WorkflowBarProps {
  mode: WorkflowViewMode;
  onMode(mode: WorkflowViewMode): void;
  /** The id of the template the stages are, or "custom". */
  template: string;
  templates: readonly TemplateInfo[];
  onTemplate(t: TemplateInfo): void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo(): void;
  onRedo(): void;
  checking: boolean;
  /** How many problems keep the definition from being saved. */
  errors: number;
  dirty: boolean;
}

export function WorkflowBar({ mode, onMode, template, templates, onTemplate, canUndo, canRedo, onUndo, onRedo, checking, errors, dirty }: WorkflowBarProps) {
  return (
    <div className="wfs-bar" role="toolbar" aria-label="Workflow definition">
      <div className="seg" role="group" aria-label="View of the definition">
        {(["canvas", "list"] as const).map((m) => (
          <button key={m} type="button" className={`seg-btn${mode === m ? " is-on" : ""}`} aria-pressed={mode === m} onClick={() => onMode(m)}>
            {m === "canvas" ? "Canvas" : "List"}
          </button>
        ))}
      </div>
      <label className="wfs-template">
        <span className="st-label">Template</span>
        <select
          className="select"
          aria-label="Workflow template"
          value={template}
          onChange={(e) => {
            const t = templates.find((x) => x.id === e.target.value);
            if (t) onTemplate(t);
          }}
        >
          {templates.map((t) => (
            <option key={t.id} value={t.id} title={t.description}>
              {t.title}
            </option>
          ))}
          <option value="custom" disabled={template !== "custom"}>
            Custom
          </option>
        </select>
      </label>
      <div className="wfs-history">
        <button type="button" className="btn btn-sm btn-ghost" disabled={!canUndo} onClick={onUndo} title="Ctrl / ⌘ + Z">
          Undo
        </button>
        <button type="button" className="btn btn-sm btn-ghost" disabled={!canRedo} onClick={onRedo} title="Ctrl / ⌘ + Shift + Z">
          Redo
        </button>
      </div>
      <span className="st-spacer" />
      {dirty && <span className="st-dirty">Unsaved changes</span>}
      <span className={`st-layer wfs-check${errors && !checking ? " is-error" : ""}`} role="status">
        {checking ? "Checking…" : errors ? `${errors} problem${errors === 1 ? "" : "s"}` : "Valid"}
      </span>
    </div>
  );
}

/** Asked before a template replaces stages that hold unsaved edits. */
export function TemplateConfirm({ template, onConfirm, onCancel }: { template: TemplateInfo; onConfirm(): void; onCancel(): void }) {
  return (
    <Dialog
      title={`Load The ${template.title} Template?`}
      onClose={onCancel}
      actions={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Keep My Edits
          </button>
          <button type="button" className="btn btn-primary" onClick={onConfirm}>
            Load Template
          </button>
        </>
      }
    >
      <p className="modal-sub">
        {template.description} It replaces the stages you have here, with the edits you have not saved. Undo brings them back; nothing is stored until you save.
      </p>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// The canvas view
// ---------------------------------------------------------------------------

export interface WorkflowCanvasViewProps {
  stages: StageDraft[];
  meta: WorkflowEditorMeta;
  problems: readonly Problem[];
  checking: boolean;
  /** The stages as they are stored. */
  saved: readonly StageDraft[];
  automation: AutomationState;
  statusMap: Readonly<Record<string, StatusTarget>>;
  mappable: readonly string[];
  agentName(id: string): string;
  /** A new stage list; edits with the same `tag` are one step of the history. */
  onStages(next: StageDraft[], tag?: string): void;
  onStatus(stage: string, status: string, transition: string): void;
  onToast: Toast;
  busy?: boolean;
  /** Changes when a template was loaded: the canvas opens again on the lifecycle. */
  resetKey?: number;
}

interface PendingRemoval {
  id: string;
  impact: RemovalImpact;
  backTo: string;
}

const NO_INSET = { right: 0, bottom: 0 };

export function WorkflowCanvasView({ stages, meta, problems, checking, saved, automation, statusMap, mappable, agentName, onStages, onStatus, onToast, busy, resetKey }: WorkflowCanvasViewProps) {
  const [picked, setPicked] = useState<string | null>(null);
  const [focus, setFocus] = useState<{ select: string; n: number } | null>(null);
  const [pending, setPending] = useState<PendingRemoval | null>(null);
  const panel = useRef<HTMLElement>(null);
  const toPanel = useRef(false);
  const items = meta.stageItems ?? {};

  // The lifecycle goes on in a next line where the canvas is narrower than it is long at a size that reads; for Fit
  // it is laid out to show all of the canvas largest, until the lifecycle is asked for again, a template is loaded or
  // the canvas changes its width.
  const [width, setWidth] = useState<number | undefined>(undefined);
  const [fitted, setFitted] = useState<number | null>(null);
  useEffect(() => setFitted(null), [width, resetKey]);
  const wrap = fitted ?? wrapFor(width);
  const lane = useMemo(() => (automation.view ? laneGroups(automation.view) : []), [automation.view]);
  const input: Omit<WorkflowGraphInput, "wrap"> = { stages, fixed: meta.fixedStages, problems, agentName, mark: (st) => stageMark(automation.view, st), lane, items };
  const graph = useMemo(
    () => buildWorkflowGraph({ ...input, wrap }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [stages, meta.fixedStages, problems, automation.view, lane, items, wrap],
  );
  // What was selected may be gone (removed, undone): then nothing is.
  const selected = keepSelection(picked, graph);
  const errors = problems.filter((p) => p.severity === "error");

  // The panel lies over the canvas — at its right, or as a sheet from the bottom of a narrow window — instead of
  // taking room from it: the canvas is told how much it covers, and brings the selected box into sight beside it.
  const body = useRef<HTMLDivElement>(null);
  const [inset, setInset] = useState(NO_INSET);
  useLayout(() => {
    const el = panel.current;
    const canvas = body.current?.querySelector<HTMLElement>(".wfc");
    if (!el || !canvas || !selected) return setInset(NO_INSET);
    const measure = () => {
      const p = el.getBoundingClientRect();
      const c = canvas.getBoundingClientRect();
      let next = NO_INSET;
      if (p.width > 0 && p.height > 0) {
        const sheet = p.left <= c.left + 1 && p.right >= c.right - 1;
        next = sheet ? { right: 0, bottom: Math.round(Math.max(0, Math.min(c.height, c.bottom - p.top))) } : { right: Math.round(Math.max(0, Math.min(c.width, c.right - p.left))), bottom: 0 };
      }
      setInset((cur) => (cur.right === next.right && cur.bottom === next.bottom ? cur : next));
    };
    // A sheet: the canvas is brought to the top of the window, so that the selected box shows over the sheet.
    const p = el.getBoundingClientRect();
    const c = canvas.getBoundingClientRect();
    if (p.left <= c.left + 1 && p.right >= c.right - 1) {
      // What scrolls the page: the canvas shows from its top edge down (bars of the page may stand over the rest).
      let scroller: HTMLElement | null = canvas.parentElement;
      while (scroller && !(/(auto|scroll)/.test(getComputedStyle(scroller).overflowY) && scroller.scrollHeight > scroller.clientHeight)) scroller = scroller.parentElement;
      const from = Math.max(0, scroller?.getBoundingClientRect().top ?? 0);
      if (c.top < from - 1 || Math.min(c.bottom, p.top) - Math.max(c.top, from) < Math.min(220, c.height)) canvas.scrollIntoView({ block: "start" });
    }
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      ro?.disconnect();
    };
  }, [selected]);

  const ask = (select: string) => setFocus((f) => ({ select, n: (f?.n ?? 0) + 1 }));
  const select = (next: string | null, opts?: { toPanel?: boolean }) => {
    setPicked(next);
    toPanel.current = !!next && !!opts?.toPanel;
  };
  // The keyboard opened the panel: the focus goes into it.
  useEffect(() => {
    if (!toPanel.current || !selected) return;
    toPanel.current = false;
    const el = panel.current;
    (el?.querySelector<HTMLElement>(".wfp-body input, .wfp-body select, .wfp-body textarea") ?? el)?.focus({ preventScroll: true });
  });
  const close = () => {
    const was = selected;
    setPicked(null);
    // Back to the box the panel was about.
    const sel = readSelection(was);
    if (was) ask(sel?.kind === "edge" ? `stage:${sel.id}` : was);
  };

  const insert = (at: FlowSlot, kind: InsertKind) => {
    const r = insertStage(stages, at, kind);
    onStages(r.stages);
    setPicked(`stage:${r.id}`);
    ask(`stage:${r.id}`);
  };
  const doRemove = (id: string, backTo?: string) => {
    const before = predecessors(stages, id)[0]?.id;
    onStages(removeStageById(stages, id, backTo ? { backTo } : {}));
    const sel = readSelection(selected);
    if (sel && (sel.kind === "stage" || sel.kind === "edge") && sel.id === id) setPicked(null);
    if (before) ask(`stage:${before}`);
  };
  const remove = (id: string) => {
    if (indexOfStage(stages, id) < 0) return;
    const impact = removalImpact(stages, id, items);
    if (impact.items.length || impact.sendBacks.length) setPending({ id, impact, backTo: impact.suggestion ?? "" });
    else doRemove(id);
  };
  const moveTo = (id: string, at: FlowSlot) => {
    onStages(moveStageTo(stages, id, at));
    ask(`stage:${id}`);
  };
  const shift = (id: string, by: -1 | 1) => {
    onStages(shiftStage(stages, id, by));
    ask(`stage:${id}`);
  };

  return (
    <div className="wfs">
      <div className={`wfs-problems${errors.length ? " has-errors" : ""}`} role="region" aria-label="Problems of the definition" aria-live="polite">
        {errors.length === 0 ? (
          <span className="wfs-ok">{checking ? "Checking the definition…" : "No problems: the definition can be saved."}</span>
        ) : (
          <>
            <strong className="wfs-problems-title">
              {errors.length} problem{errors.length === 1 ? "" : "s"} — fix {errors.length === 1 ? "it" : "them"} to save
            </strong>
            <ul className="wfs-problem-list">
              {errors.map((p, i) => {
                const name = p.index !== undefined ? stages[p.index]?.label || p.stage || `stage ${p.index + 1}` : null;
                return (
                  <li key={`${p.index ?? "w"}:${i}`}>
                    {p.stage !== undefined && name ? (
                      <button
                        type="button"
                        className="wfs-problem"
                        onClick={() => {
                          const to = p.edge && stages[p.index as number]?.[p.edge] && graph.edges.some((e) => e.select === `edge:${p.stage}:${p.edge}`) ? `edge:${p.stage}:${p.edge}` : `stage:${p.stage}`;
                          setPicked(to);
                          ask(`stage:${p.stage}`);
                        }}
                      >
                        <span className="wfs-problem-where">{name}</span>
                        {p.message}
                      </button>
                    ) : (
                      <span className="wfs-problem wfs-problem-general">
                        <span className="wfs-problem-where">Workflow</span>
                        {p.message}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
      <div className="wfs-body" ref={body}>
        <WorkflowCanvas
          graph={graph}
          selected={selected}
          onSelect={select}
          onInsert={insert}
          onRemove={remove}
          onMove={moveTo}
          onShift={shift}
          focus={focus}
          disabled={busy}
          onWidth={setWidth}
          onView={(view, room) => setFitted(view === "fit" ? fitWrap(input, room) : null)}
          inset={inset}
          resetKey={resetKey}
        />
        <WorkflowPanel
          root={panel}
          selection={selected}
          stages={stages}
          meta={meta}
          problems={problems}
          saved={saved}
          automation={automation}
          statusMap={statusMap}
          mappable={mappable}
          items={items}
          agentName={agentName}
          onStages={(next, tag, sel) => {
            onStages(next, tag);
            if (sel !== undefined) setPicked(sel);
          }}
          onStatus={onStatus}
          onSelect={(s) => select(s)}
          onInsert={insert}
          onRemove={remove}
          onShift={shift}
          onClose={close}
          onToast={onToast}
          busy={busy}
        />
      </div>
      <Legend />
      {pending && (
        <RemovalDialog
          pending={pending}
          stages={stages}
          onBackTo={(backTo) => setPending({ ...pending, backTo })}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            doRemove(pending.id, pending.backTo || undefined);
            setPending(null);
          }}
        />
      )}
    </div>
  );
}

/** What the lines and the signs of the canvas mean, under it: there whether or not something is selected. */
function Legend() {
  return (
    <div className="wfs-legend">
      <ul className="wfs-lines" aria-label="What the lines mean">
        <li>
          <span className="wfp-line wfp-line-next" aria-hidden="true" /> hands on to
        </li>
        <li>
          <span className="wfp-line wfp-line-back" aria-hidden="true" /> sends back to
        </li>
        <li>
          <span className="wfp-line wfp-line-reject" aria-hidden="true" /> a gate&rsquo;s or a sign-off&rsquo;s no
        </li>
        <li>
          <span className="wfp-line wfp-line-answer" aria-hidden="true" /> answers return
        </li>
        <li>
          <span className="wfp-line wfp-line-drive" aria-hidden="true" /> the tick moves work
        </li>
      </ul>
      <p className="st-hint wfs-foot">
        Click a box or a line to set it up. {CanvasGlyph.plus} on a line adds a step there; {CanvasGlyph.minus} on a box removes it; drag a box onto a + to move it. Keyboard: arrow keys walk the boxes, <kbd>Enter</kbd> opens one, <kbd>+</kbd> adds a step after it, <kbd>Delete</kbd> removes it, <kbd>Alt</kbd> + <kbd>←</kbd> / <kbd>→</kbd> move it, <kbd>Ctrl</kbd> / <kbd>⌘</kbd> + <kbd>Z</kbd> undoes. Nothing is stored until you save.
      </p>
    </div>
  );
}

function RemovalDialog({ pending, stages, onBackTo, onCancel, onConfirm }: { pending: PendingRemoval; stages: readonly StageDraft[]; onBackTo(id: string): void; onCancel(): void; onConfirm(): void }) {
  const { id, impact, backTo } = pending;
  const gone = stages[indexOfStage(stages, id)];
  const name = gone?.label || id;
  const label = (x: string) => stages.find((s) => s.id === x)?.label || x;
  const n = impact.items.length;
  const options = stages.filter((s) => s.kind !== "terminal" && s.id !== id);
  const needsOne = impact.sendBacks.some((s) => s.required && s.id !== backTo);
  return (
    <Dialog
      title={`Remove ${name}?`}
      onClose={onCancel}
      actions={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Keep The Stage
          </button>
          <button type="button" className="btn btn-danger-solid" onClick={onConfirm}>
            Remove Stage
          </button>
        </>
      }
    >
      {n > 0 && (
        <p className="modal-sub" data-testid="removal-items">
          <strong>
            {n === 1 ? "1 work item is" : `${n} work items are`} in this stage now
          </strong>{" "}
          ({impact.items.slice(0, 5).join(", ")}
          {n > 5 ? `, and ${n - 5} more` : ""}). Nothing is lost, but once the workflow is saved {n === 1 ? "it is" : "they are"} in a stage it does not have and no agent works {n === 1 ? "it" : "them"}: move {n === 1 ? "it" : "each"} to a stage that exists (the board's “Not in this workflow” column, or the inbox).
        </p>
      )}
      {impact.sendBacks.length > 0 && (
        <div className="modal-sub" data-testid="removal-backs">
          <p>
            <strong>{impact.sendBacks.map((s) => s.label).join(", ")}</strong> {impact.sendBacks.length === 1 ? "sends" : "send"} work back to it. Where should {impact.sendBacks.length === 1 ? "it" : "they"} send work back to instead?
          </p>
          <label className="st-field">
            <span className="st-label">Send Work Back To</span>
            <select className="select" aria-label="Send work back to, instead" value={backTo} onChange={(e) => onBackTo(e.target.value)}>
              <option value="">Nowhere (decide later)</option>
              {options.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label || s.id}
                </option>
              ))}
            </select>
            <span className="st-hint">
              {backTo ? `A stage that would send work back to itself is left without a target.` : "Without a target an agent stage blocks the work item for you on a failure."}
              {needsOne && !backTo ? " A gate needs one: the check will ask for it." : ""}
            </span>
          </label>
        </div>
      )}
      {impact.handsOnTo && <p className="modal-sub">What handed on to it will hand on to {label(impact.handsOnTo)}.</p>}
    </Dialog>
  );
}
