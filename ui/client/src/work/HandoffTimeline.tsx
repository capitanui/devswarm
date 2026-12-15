/**
 * A work item's hand-off timeline: the stage rail, then every run joined to
 * the next by what it handed over, with gates as nodes of their own and
 * moves back to an earlier stage marked as bounces. Draws what handoff.ts
 * built; each run card is a link to the run page.
 */
import { Link } from "../shell/Link";
import { buildPath } from "../shell/router";
import { fmtDuration, fmtTokens, fmtUsd, shortModel } from "../runTypes";
import { inboxPath } from "../inbox/inboxModel";
import { whoLabel, type Handoff, type HandoffEdge, type HandoffNode, type StageMove } from "./handoff";
import { RunStatusMark, StateMark, type MarkName, type Tone } from "./marks";

export interface HandoffLabels {
  stage(id: string): string;
  agent(id: string): string;
}

const clock = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
};

function MoveLine({ m, labels }: { m: StageMove; labels: HandoffLabels }) {
  return (
    <li className={`ho-move ho-move-${m.kind}`}>
      <span className="ho-move-stages">
        {m.from ? labels.stage(m.from) : "New"} <span aria-hidden="true">→</span> <strong>{labels.stage(m.to)}</strong>
      </span>
      <span className="ho-by">
        by {whoLabel(m.by, labels.agent)}
        {m.kind === "bounce" ? " · bounce back" : ""}
      </span>
      {m.note && <span className="ho-note">{m.note}</span>}
    </li>
  );
}

function RunCard({ n, labels, now }: { n: Extract<HandoffNode, { type: "run" }>; labels: HandoffLabels; now: number }) {
  const s = n.step;
  const ms = s.endedAt ? Date.parse(s.endedAt) - Date.parse(s.startedAt) : n.live ? now - Date.parse(s.startedAt) : undefined;
  const to = buildPath({ section: "runs", view: "runs", runId: s.runId, ...(s.type === "subagent" && s.toolUseId ? { node: s.toolUseId } : {}) });
  return (
    <article className={`ho-card ho-run${n.live ? " is-live" : ""}`}>
      <header className="ho-card-head">
        <Link to={to} className="ho-agent" title={s.type === "subagent" ? "Open the run this sub-agent ran inside, at its step" : "Open the run"}>
          {labels.agent(s.agent)}
        </Link>
        <RunStatusMark status={s.status} />
        {n.stage && <span className="ho-stage">{labels.stage(n.stage)}</span>}
        <span className="ho-via">{s.via}</span>
        <span className="ho-when">
          {clock(s.startedAt)}
          {ms !== undefined ? ` · ${fmtDuration(ms)}` : ""}
        </span>
      </header>
      {s.label && s.label !== s.agent && <p className="ho-label">{s.label}</p>}
      {n.moves.length > 0 && (
        <ul className="ho-moves" aria-label="Stage moves this run made">
          {n.moves.map((m, i) => (
            <MoveLine key={i} m={m} labels={labels} />
          ))}
        </ul>
      )}
      {s.summary && <p className="ho-summary">{s.summary}</p>}
      <footer className="ho-facts">
        {s.model && <span>{shortModel(s.model)}</span>}
        <span>{s.costUsd !== undefined ? fmtUsd(s.costUsd) : s.type === "subagent" ? "cost in its parent run" : "cost not reported"}</span>
        {s.tokens !== undefined && <span>{fmtTokens(s.tokens)} tokens</span>}
        {s.toolUses !== undefined && <span>{s.toolUses} tool calls</span>}
        <Link to={to} className="ho-open">
          Open run
        </Link>
      </footer>
    </article>
  );
}

const GATE_WORD: Record<string, string> = { question: "Question", gate: "Approval gate", signoff: "Test sign-off" };
const GATE_STATE: Record<string, [MarkName, Tone, string]> = {
  pending: ["waiting", "waiting", "Waiting on you"],
  approved: ["ok", "ok", "Approved"],
  rejected: ["error", "error", "Rejected"],
  answered: ["ok", "ok", "Answered"],
};

function GateCard({ n, labels }: { n: Extract<HandoffNode, { type: "gate" }>; labels: HandoffLabels }) {
  const [icon, tone, word] = GATE_STATE[n.state];
  return (
    <article className={`ho-card ho-gate ho-gate-${n.state}`}>
      <header className="ho-card-head">
        <span className="ho-gate-kind">
          <StateMark icon={n.kind === "question" ? "question" : n.kind === "signoff" ? "signoff" : "gate"} tone="waiting" label={GATE_WORD[n.kind]} />
        </span>
        <StateMark icon={icon} tone={tone} label={word} />
        <span className="ho-stage">{labels.stage(n.stage)}</span>
        <span className="ho-when">{clock(n.at)}</span>
      </header>
      {n.state === "pending" ? (
        <p className="ho-label">
          {n.note ? `${n.note} ` : ""}
          {n.inboxId && (
            <Link to={inboxPath(n.inboxId)} className="ho-open">
              Decide in the inbox
            </Link>
          )}
        </p>
      ) : (
        <p className="ho-label">
          {whoLabel(n.by ?? "ui", labels.agent)} moved it on to <strong>{n.to ? labels.stage(n.to) : "the next stage"}</strong>
          {n.note ? `: ${n.note}` : "."}
        </p>
      )}
    </article>
  );
}

function Edge({ e }: { e: HandoffEdge }) {
  return (
    <li className={`ho-edge ho-edge-${e.kind}`} aria-label={`Hand-off: ${e.label}`}>
      <span className="ho-edge-line" aria-hidden="true" />
      <StateMark icon={e.kind === "bounce" ? "bounce" : e.kind === "aside" ? "aside" : "forward"} tone={e.kind === "bounce" ? "warn" : "neutral"} label={e.label} />
    </li>
  );
}

export function StageRail({ handoff, labels }: { handoff: Handoff; labels: HandoffLabels }) {
  return (
    <div className="ho-rail">
      <ol className="ho-rail-track" aria-label="Stages this work item has been in">
        {handoff.rail.map((r) => (
          <li key={r.stage} className={`ho-rail-stage${r.current ? " is-current" : ""}`} aria-current={r.current ? "step" : undefined}>
            {labels.stage(r.stage)}
            {r.visits > 1 && <span className="ho-rail-count" title={`Entered ${r.visits} times`}>×{r.visits}</span>}
          </li>
        ))}
      </ol>
      <p className="ho-rail-meta">{handoff.bounces === 0 ? "No bounce back so far." : `${handoff.bounces} bounce${handoff.bounces === 1 ? "" : "s"} back to an earlier stage.`}</p>
    </div>
  );
}

export function HandoffTimeline({ handoff, labels, now, newestFirst }: { handoff: Handoff; labels: HandoffLabels; now: number; newestFirst?: boolean }) {
  if (handoff.nodes.length === 0) return <p className="ho-empty">No agent run or decision is recorded for this work item yet.</p>;
  const edgeInto = new Map(handoff.edges.map((e) => [e.to, e]));
  const rows = handoff.nodes.map((n) => ({ n, edge: edgeInto.get(n.id) }));
  if (newestFirst) rows.reverse();
  return (
    <ol className={`ho${newestFirst ? " ho-newest" : ""}`} aria-label={newestFirst ? "Hand-offs, the latest first" : "Hand-offs, in the order they happened"}>
      {rows.map(({ n, edge }) => {
        const node = (
          <li key={n.id} className={`ho-node ho-node-${n.type}`}>
            {n.type === "run" ? (
              <RunCard n={n} labels={labels} now={now} />
            ) : n.type === "gate" ? (
              <GateCard n={n} labels={labels} />
            ) : (
              <article className={`ho-card ho-aside ho-aside-${n.move.kind}`}>
                <ul className="ho-moves">
                  <MoveLine m={n.move} labels={labels} />
                </ul>
                <span className="ho-when">{clock(n.move.at)}</span>
              </article>
            )}
          </li>
        );
        const link = edge ? <Edge key={`e-${n.id}`} e={edge} /> : null;
        // Oldest first the edge leads into its node; newest first it follows it.
        return newestFirst ? [node, link] : [link, node];
      })}
    </ol>
  );
}
