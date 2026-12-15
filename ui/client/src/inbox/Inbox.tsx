/**
 * The inbox: everything that waits on the person — questions, approval
 * gates, test sign-offs, failed and blocked work, connectors that cannot
 * work — in one list, the most urgent kind first. The open item shows what
 * is asked beside what helps to decide, and its outcomes are buttons, with a
 * field for the answer or a note. The item is part of the address
 * (/inbox/<id>), so a gate in a run's graph can link straight to it.
 */
import { useState, type ReactNode } from "react";
import { Markdown } from "../components/Markdown";
import { Link } from "../shell/Link";
import { StateMark, type MarkName } from "../work/marks";
import { ItemActions } from "./ItemActions";
import { KIND_META, KIND_ORDER, inboxPath, inboxRunPath, selectedItem, visibleItems, waited, type InboxAction, type InboxAutomation, type InboxCounts, type InboxItem, type InboxKind } from "./inboxModel";

const KIND_ICON: Record<InboxKind, MarkName> = { failed: "error", blocked: "stop", connector: "connector", automation: "warn", question: "question", gate: "gate", signoff: "signoff" };

export interface InboxProps {
  items: InboxItem[];
  counts: InboxCounts;
  /** The item the address names. */
  selectedId?: string;
  now: number;
  loaded: boolean;
  error?: string | null;
  /** Ids of the items an action is being sent for. */
  busy?: ReadonlySet<string>;
  /** What a stage is called. */
  stageLabel?(stage: string): string;
  onAct(item: InboxItem, action: InboxAction, text: string): void;
  /** What automation did, and whether it is paused; left out when the server does not say. */
  automation?: InboxAutomation;
  /** Pause or resume automation; take back an automatic decision. */
  onPauseAutomation?(paused: boolean): void;
  onUndo?(recordId: string): void;
  /** The changes of a work item (its diff), for the context panel; left out when not given. */
  renderDiff?(key: string): ReactNode;
}

function KindMark({ kind, compact }: { kind: InboxKind; compact?: boolean }) {
  const m = KIND_META[kind];
  return <StateMark icon={KIND_ICON[kind]} tone={m.tone} label={m.label} compact={compact} />;
}

function Detail({ item, now, busy, stageLabel, onAct, renderDiff }: { item: InboxItem; now: number; busy: boolean; stageLabel(stage: string): string; onAct: InboxProps["onAct"]; renderDiff?: InboxProps["renderDiff"] }) {
  const run = inboxRunPath(item);
  const last = item.context.lastRun;
  return (
    <article className="ib-detail" aria-labelledby="ib-detail-title">
      <header className="ib-detail-head">
        <KindMark kind={item.kind} />
        <h2 id="ib-detail-title" className="ib-detail-title">
          {item.key && <span className="ib-key">{item.key}</span>}
          {item.title}
        </h2>
        <span className="ib-age" title={item.since}>
          {item.parked ? "Parked · " : ""}waiting {waited(item.since, now)}
        </span>
      </header>
      <div className="ib-cols">
        <section className="ib-request" aria-label="What is asked">
          <h3 className="ib-h">Request</h3>
          <Markdown source={item.request} />
          <ItemActions item={item} busy={busy} onAct={onAct} />
        </section>
        <aside className="ib-context" aria-label="Context">
          <h3 className="ib-h">Context</h3>
          <dl className="ib-facts">
            {item.context.stage && (
              <div>
                <dt>Stage</dt>
                <dd>{stageLabel(item.context.stage)}</dd>
              </div>
            )}
            {last && (
              <div>
                <dt>Last run</dt>
                <dd>
                  <Link to={`/runs/${encodeURIComponent(last.id)}`}>
                    {last.agent}
                    {last.label ? ` · ${last.label}` : ""}
                  </Link>{" "}
                  — {last.status}
                  {last.reason ? ` (${last.reason})` : ""}
                </dd>
              </div>
            )}
            {run && (
              <div>
                <dt>In the trace</dt>
                <dd>
                  <Link to={run}>Open the step of the run that raised this</Link>
                </dd>
              </div>
            )}
            {item.key && (
              <div>
                <dt>Work item</dt>
                <dd>
                  <Link to={`/work/item/${encodeURIComponent(item.key)}`}>{item.key}</Link>
                </dd>
              </div>
            )}
          </dl>
          {item.context.detail && (
            <div className="ib-detail-md">
              <Markdown source={item.context.detail} />
            </div>
          )}
          {/* What the work item changed so far, read when it is opened. */}
          {item.key && renderDiff && <div className="ib-diff">{renderDiff(item.key)}</div>}
        </aside>
      </div>
    </article>
  );
}

/** "Done automatically": what a rule decided without the person, with the facts it read, and Undo where that is possible. */
function DoneAutomatically({ a, now, onUndo }: { a: InboxAutomation; now: number; onUndo?: (id: string) => void }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!a.done.length) return null;
  return (
    <section className="ib-auto" aria-label="Done automatically">
      <h2 className="ib-auto-title">
        Done automatically <span className="ib-auto-count">{a.done.length}</span>
        <span className="ib-auto-hint">kept for {a.keepDone}</span>
      </h2>
      <ol className="ib-auto-list">
        {a.done.map((r) => (
          <li key={r.id} className={`ib-auto-item${r.undo?.doneAt ? " is-undone" : ""}`} data-record={r.id}>
            <div className="ib-auto-row">
              <span className="ib-auto-what">
                {r.item?.key && <span className="ib-key">{r.item.key}</span>}
                {r.outcome === "dry-run" ? <em>Dry run: </em> : null}
                {r.what}
              </span>
              <span className="ib-age" title={r.at}>
                {waited(r.at, now)} ago
              </span>
            </div>
            <div className="ib-auto-row">
              <span className="ib-auto-rule">
                by rule <code>{r.rule}</code>
                {r.runId && (
                  <>
                    {" · "}
                    <Link to={`/runs/${r.runId}`}>run {r.runId}</Link>
                  </>
                )}
              </span>
              <span className="ib-auto-actions">
                {r.facts && r.facts.length > 0 && (
                  <button type="button" className="btn btn-sm btn-ghost" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? null : r.id)}>
                    Why
                  </button>
                )}
                {r.outcome === "dry-run" ? (
                  <span className="ib-auto-note">Nothing was done</span>
                ) : r.undo?.doneAt ? (
                  <span className="ib-auto-note">Undone</span>
                ) : r.undo?.possible && onUndo ? (
                  <button type="button" className="btn btn-sm" onClick={() => onUndo(r.id)}>
                    Undo
                  </button>
                ) : (
                  <span className="ib-auto-note" title={r.undo?.note}>
                    Cannot be undone{r.undo?.note ? `: ${r.undo.note}` : ""}
                  </span>
                )}
              </span>
            </div>
            {open === r.id && r.facts && (
              <ul className="ib-auto-facts">
                {r.facts.map((f) => (
                  <li key={f.id}>
                    {f.ok ? "✓" : "✕"} {f.label} — <em>{String(f.value)}</em>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

export function Inbox({ items, counts, selectedId, now, loaded, error, busy, stageLabel = (s) => s, onAct, renderDiff, automation, onPauseAutomation, onUndo }: InboxProps) {
  const [filter, setFilter] = useState<InboxKind | null>(null);
  const [showParked, setShowParked] = useState(false);
  const named = selectedId ? items.find((i) => i.id === selectedId) : undefined;
  // An item the address names is shown even when the filter would hide it.
  const shown = visibleItems(items, filter, showParked || !!named?.parked);
  const current = named ?? selectedItem(shown, undefined);
  const kinds = KIND_ORDER.filter((k) => (counts.byKind[k] ?? 0) > 0);

  return (
    <div className="ib">
      <p className="sr-only" role="status" aria-live="polite">
        {!loaded ? "" : counts.total === 0 ? "Nothing is waiting for you" : `${counts.total} waiting for you`}
      </p>
      {error && (
        <div className="banner banner-error" role="alert">
          The inbox could not be read: {error}
        </div>
      )}
      {selectedId && !named && loaded && (
        <div className="banner" role="status">
          That item is no longer waiting: it was decided, or its work item moved on.
        </div>
      )}
      {automation && onPauseAutomation && (
        <div className={`ib-autobar${automation.paused ? " is-paused" : ""}`}>
          <span role="status">{automation.paused ? "Automation is paused: nothing is started or decided automatically." : "Automation is running."}</span>
          <button type="button" className={`btn btn-sm${automation.paused ? " btn-primary" : ""}`} onClick={() => onPauseAutomation(!automation.paused)}>
            {automation.paused ? "Resume Automation" : "Pause Automation"}
          </button>
        </div>
      )}
      {!loaded ? (
        // Not read yet — or not readable: nothing is known about what waits, so nothing is claimed.
        error ? null : <p className="ib-empty">Loading…</p>
      ) : items.length === 0 ? (
        <div className="empty-state">
          <h2>Nothing is waiting for you</h2>
          <p>Questions, approval gates, test sign-offs, failed runs, connector problems and what automation asks about appear here.</p>
        </div>
      ) : (
        <div className="ib-body">
          <nav className="ib-list" aria-label="Waiting for you">
            <div className="ib-filters" role="group" aria-label="Filter by kind">
              <button type="button" className={`ib-filter${filter === null ? " is-on" : ""}`} aria-pressed={filter === null} onClick={() => setFilter(null)}>
                All {counts.total}
              </button>
              {kinds.map((k) => (
                <button key={k} type="button" className={`ib-filter${filter === k ? " is-on" : ""}`} aria-pressed={filter === k} onClick={() => setFilter(filter === k ? null : k)}>
                  {KIND_META[k].plural} {counts.byKind[k]}
                </button>
              ))}
              {counts.parked > 0 && (
                <button type="button" className={`ib-filter${showParked ? " is-on" : ""}`} aria-pressed={showParked} onClick={() => setShowParked((v) => !v)}>
                  Parked {counts.parked}
                </button>
              )}
            </div>
            {shown.length === 0 ? (
              <p className="ib-empty">Nothing of this kind is waiting.</p>
            ) : (
              <ol className="ib-items">
                {shown.map((i) => (
                  <li key={i.id}>
                    <Link to={inboxPath(i.id)} className={`ib-item${current?.id === i.id ? " is-on" : ""}${i.parked ? " is-parked" : ""}`} aria-current={current?.id === i.id ? "true" : undefined}>
                      <KindMark kind={i.kind} />
                      <span className="ib-item-title">
                        {i.key && <span className="ib-key">{i.key}</span>}
                        {i.title}
                      </span>
                      <span className="ib-item-preview">{i.request.replace(/[#*`>_]/g, "").replace(/\s+/g, " ").trim().slice(0, 140)}</span>
                      <span className="ib-age">{waited(i.since, now)}</span>
                    </Link>
                  </li>
                ))}
              </ol>
            )}
          </nav>
          <div className="ib-main">{current ? <Detail key={current.id} item={current} now={now} busy={!!busy?.has(current.id)} stageLabel={stageLabel} onAct={onAct} renderDiff={renderDiff} /> : <p className="ib-empty">Choose an item.</p>}</div>
        </div>
      )}
      {automation && <DoneAutomatically a={automation} now={now} onUndo={onUndo} />}
    </div>
  );
}
