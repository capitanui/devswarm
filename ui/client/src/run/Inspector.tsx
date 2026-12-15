/**
 * The inspector: everything the trace holds about the selected node.
 *
 *   a model turn    the prompt as it was sent (where the harness's log has it),
 *                   the response, the reasoning (closed until asked for),
 *                   tokens by type, cost and where the figure comes from
 *   a tool call     tool, connector, input — kept when the call failed —
 *                   result, duration, the error
 *   a sub-agent     its brief, its summary, what it used
 *   the run         what was launched and how it ended
 *   a group         (a node of the aggregated graph) its calls, each a link
 *
 * Every payload can be copied; one that was cut for size is fetched whole on
 * request. "Raw events" shows the trace events behind the step, with the
 * log line each comes from.
 */
import { useEffect, useState, type ReactNode } from "react";
import { ItemActions, useInboxActions } from "../inbox/ItemActions";
import { inboxIdOfNode, inboxPath } from "../inbox/inboxModel";
import { Link } from "../shell/Link";
import { CopyButton, Icon, KIND_LABEL, Marked, StatusMark } from "./bits";
import { fmtBytes, fmtClock, fmtCost, fmtMs, fmtTokens, fmtUsd, tokenParts } from "./format";
import type { Aggregate } from "./graphLayout";
import { traceBlobUrl } from "./runStream";
import { BUILT_IN, ROOT_ID, payloadText, pathTo, runTotals, stepDuration, subagentStats, type Step, type TraceState, type TraceTree } from "./traceModel";
import type { Payload, TokenUsage, TraceBlob } from "./traceTypes";

export type BlobFetcher = (runId: string, ref: string) => Promise<TraceBlob>;

const fetchBlob: BlobFetcher = async (runId, ref) => {
  const res = await fetch(traceBlobUrl(runId, ref));
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return (await res.json()) as TraceBlob;
};

export interface InspectorProps {
  runId: string;
  state: TraceState;
  tree: TraceTree;
  /** A step id, an aggregate id, or null (the run). */
  selected: string | null;
  aggregates: ReadonlyMap<string, Aggregate>;
  query?: string;
  onSelect(id: string): void;
  /** Narrow the trace to a tool or a connector. */
  onFilter?(f: { tool?: string; connector?: string }): void;
  loadBlob?: BlobFetcher;
}

function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="insp-sec">
      <header className="insp-sec-head">
        <h3>{title}</h3>
        {actions}
      </header>
      {children}
    </section>
  );
}

/** A tool input, a result, a prompt or a text block: its text, its size, a copy button, and the rest of it when it was cut. */
function PayloadView({ runId, title, payload, query, tone, loadBlob }: { runId: string; title: string; payload: Payload | undefined; query?: string; tone?: "error"; loadBlob: BlobFetcher }) {
  const [whole, setWhole] = useState<{ ref: string; text: string; truncated: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = payload?.blobRef;
  useEffect(() => {
    setWhole(null);
    setErr(null);
  }, [ref, runId]);
  if (!payload) return null;
  const text = whole && whole.ref === ref ? whole.text : payloadText(payload);
  const cut = !!payload.truncated && !(whole && whole.ref === ref);
  const load = async () => {
    if (!ref) return;
    setBusy(true);
    setErr(null);
    try {
      const b = await loadBlob(runId, ref);
      setWhole({ ref, text: typeof b.value === "string" ? b.value : JSON.stringify(b.value, null, 2), truncated: b.truncated });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section
      title={title}
      actions={
        <span className="insp-actions">
          <span className="insp-size">{fmtBytes(payload.size)}</span>
          <CopyButton text={text} title={cut ? "Copies the part shown; load the whole payload first to copy all of it" : undefined} />
        </span>
      }
    >
      {text === "" ? <p className="insp-none">Empty.</p> : (
        <pre className={`insp-pre${tone === "error" ? " insp-pre-error" : ""}`} tabIndex={0}>
          <Marked text={text} query={query} />
        </pre>
      )}
      {cut && (
        <p className="insp-cut">
          Showing the beginning of {fmtBytes(payload.size)}.{" "}
          {ref ? (
            <button type="button" className="btn btn-ghost btn-sm" onClick={load} disabled={busy}>
              {busy ? "Loading…" : "Load all of it"}
            </button>
          ) : (
            "The rest was not kept."
          )}
        </p>
      )}
      {whole?.truncated && whole.ref === ref && <p className="insp-cut">The payload is larger than can be shown: this is its beginning.</p>}
      {err && (
        <p className="insp-cut insp-err" role="alert">
          The payload could not be loaded: {err}
        </p>
      )}
    </Section>
  );
}

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  const shown = rows.filter(([, v]) => v !== undefined && v !== null && v !== "" && v !== false);
  if (!shown.length) return null;
  return (
    <dl className="insp-facts">
      {shown.map(([k, v], i) => (
        // Two facts may share a label; the position tells them apart.
        <div key={`${i}:${k}`}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function timing(s: Step, tree: TraceTree, duration?: string): [string, ReactNode][] {
  const t0 = tree.startMs;
  return [
    ["Duration", duration ?? fmtMs(stepDuration(s))],
    ["Started", s.startMs !== undefined ? `${fmtClock(s.startMs)} UTC${t0 !== undefined ? ` (+${fmtMs(s.startMs - t0)})` : ""}` : undefined],
    ["Ended", s.endMs !== undefined && s.status !== "streaming" && s.status !== "waiting" ? `${fmtClock(s.endMs)} UTC` : undefined],
  ];
}

function Raw({ events }: { events: unknown[] }) {
  const shown = events.filter(Boolean);
  if (!shown.length) return null;
  const text = () => JSON.stringify(shown, null, 2);
  return (
    <details className="insp-raw">
      <summary>Raw events ({shown.length})</summary>
      <div className="insp-raw-body">
        <CopyButton text={text} label="Copy JSON" />
        <pre className="insp-pre" tabIndex={0}>
          {text()}
        </pre>
      </div>
    </details>
  );
}

function Crumbs({ tree, id, onSelect }: { tree: TraceTree; id: string; onSelect(id: string): void }) {
  const path = pathTo(tree, id).slice(0, -1);
  if (!path.length) return null;
  return (
    <nav className="insp-crumbs" aria-label="Where this step is in the run">
      {path.map((p) => {
        const s = tree.steps.get(p)!;
        return (
          <button key={p} type="button" className="insp-crumb" onClick={() => onSelect(p)} title={s.title}>
            {p === ROOT_ID ? "Run" : s.kind === "llm" ? "Turn" : s.title}
            <Icon name="chevron" />
          </button>
        );
      })}
    </nav>
  );
}

function StepList({ tree, ids, onSelect }: { tree: TraceTree; ids: readonly string[]; onSelect(id: string): void }) {
  const CAP = 200;
  return (
    <>
      <ul className="insp-steps">
        {ids.slice(0, CAP).map((id) => {
          const s = tree.steps.get(id);
          if (!s) return null;
          return (
            <li key={id}>
              <button type="button" className="insp-step" onClick={() => onSelect(id)}>
                <span className={`rk-${s.kind}`}>
                  <Icon name={s.kind} />
                </span>
                <span className="insp-step-title">{s.detail && s.kind !== "llm" ? `${s.title} — ${s.detail}` : s.title}</span>
                <StatusMark status={s.status} compact />
                <span className="insp-step-ms">{fmtMs(stepDuration(s))}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {ids.length > CAP && (
        <p className="insp-cut">
          Showing {CAP} of {ids.length}. Narrow the trace with the search or the filters to see the others.
        </p>
      )}
    </>
  );
}

export function Inspector({ runId, state, tree, selected, aggregates, query, onSelect, onFilter, loadBlob = fetchBlob }: InspectorProps) {
  const inbox = useInboxActions();
  const agg = selected ? aggregates.get(selected) : undefined;
  if (agg) {
    return (
      <div className="insp" aria-label="Details of the selected group">
        <header className="insp-head">
          <span className="insp-kind">{agg.kind === "model" ? "Model" : agg.kind === "connector" ? "Connector" : agg.kind === "tool" ? "Tool" : agg.kind === "subagent" ? "Sub-agent type" : "Human requests"}</span>
          <h2 className="insp-title">{agg.title}</h2>
        </header>
        <Facts
          rows={[
            [agg.kind === "model" ? "Turns" : "Calls", String(agg.calls)],
            ["Failed", agg.errors ? String(agg.errors) : "None"],
            ["Time, added up", fmtMs(agg.ms)],
            ["Tokens", agg.kind === "model" && agg.tokens ? fmtTokens(agg.tokens) : undefined],
            ["Connector", agg.kind === "tool" ? (agg.connector === BUILT_IN ? "Built-in" : agg.connector) : undefined],
          ]}
        />
        {onFilter && (agg.kind === "tool" || agg.kind === "connector") && (
          <p>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => onFilter(agg.kind === "tool" ? { tool: agg.name } : { connector: agg.name })}>
              Show only these in the trace
            </button>
          </p>
        )}
        <Section title={agg.kind === "model" ? "Turns" : "Calls"}>
          <StepList tree={tree} ids={agg.stepIds} onSelect={onSelect} />
        </Section>
      </div>
    );
  }

  const id = selected && tree.steps.has(selected) ? selected : ROOT_ID;
  const s = tree.steps.get(id);
  if (!s) return <div className="insp insp-blank">Nothing is selected.</div>;
  const missing = selected && selected !== id;
  const head = (
    <>
      {missing && (
        <p className="insp-cut" role="status">
          The step this address names ({selected}) is not in the trace (yet). Showing the run.
        </p>
      )}
      <Crumbs tree={tree} id={id} onSelect={onSelect} />
      <header className="insp-head">
        <span className={`insp-kind rk-${s.kind}`}>
          <Icon name={s.kind} /> {KIND_LABEL[s.kind]}
        </span>
        <h2 className="insp-title">
          <Marked text={s.kind === "tool" ? (s.name ?? s.title) : s.title} query={query} />
        </h2>
        {/* The run is called by how it ended (stopped, interrupted …), as its header calls it — not by the tone alone. */}
        <StatusMark status={s.status} label={s.kind === "run" && typeof state.ended?.status === "string" && state.ended.status ? state.ended.status.charAt(0).toUpperCase() + state.ended.status.slice(1) : undefined} />
      </header>
    </>
  );
  /** What every payload view of this step is given. */
  const pv = { runId, query, loadBlob };

  if (s.kind === "run") {
    const st = state.started;
    const en = state.ended;
    const totals = runTotals(en);
    const subs = subagentStats(en);
    return (
      <div className="insp" aria-label="Details of the run">
        {head}
        <Facts
          rows={[
            ["Agent", st?.agentName ?? st?.agent],
            ["Action", st?.label],
            ["Harness", st?.harness],
            ["Model", st?.model],
            ["Effort", st?.effort],
            ["Budget", st?.budgetUsd !== undefined ? fmtUsd(st.budgetUsd) : undefined],
            ["Session", st?.sessionId],
            // How it ended; when it ended is the "Ended" of the times below.
            ["Outcome", en ? `${en.status || "unknown"}${en.reason ? ` — ${en.reason}` : ""}` : undefined],
            ["Time in the model's API", en?.durationApiMs !== undefined ? fmtMs(en.durationApiMs) : undefined],
            ["Time to first output", en?.ttftMs !== undefined ? fmtMs(en.ttftMs) : undefined],
            ["Tool calls left open", en?.openToolCalls ? String(en.openToolCalls) : undefined],
            ["Sub-agents", subs.count ? `${subs.count}${subs.failed ? `, ${subs.failed} failed` : ""}` : undefined],
            ...timing(s, tree),
          ]}
        />
        <Usage title="Tokens and cost of the run" tokens={s.tokens} tokenTotal={s.tokenTotal} cost={fmtCost(s.costUsd, s.cost)} source={en ? totals.costSource : undefined} covers={!en ? "The run so far" : totals.partial ? "Part of the run: it did not finish, or part is an estimate" : undefined} />
        {st?.prompt ? <PayloadView {...pv} title="Prompt, as sent at launch" payload={st.prompt} /> : <Section title="Prompt"><p className="insp-none">The launch prompt was not recorded for this run (it was launched before traces were kept).</p></Section>}
        {en?.result && <PayloadView {...pv} title="Result" payload={en.result} tone={en.isError ? "error" : undefined} />}
        {Array.isArray(st?.connectors) && st.connectors.length > 0 && (
          <Section title="Connectors given">
            <p className="insp-chips">{st.connectors.map((c) => <span key={c} className="insp-chip">{c}</span>)}</p>
          </Section>
        )}
        {Array.isArray(st?.tools) && st.tools.length > 0 && (
          <Section title={`Tools allowed (${st.tools.length})`}>
            <p className="insp-chips">{st.tools.map((c) => <span key={c} className="insp-chip">{c}</span>)}</p>
          </Section>
        )}
        <Raw events={[st, en]} />
      </div>
    );
  }

  if (s.kind === "llm") {
    const t = state.turns.get(s.id);
    const parent = s.parentId ? tree.steps.get(s.parentId) : undefined;
    const siblings = parent ? parent.children.filter((c) => tree.steps.get(c)?.kind === "llm") : [];
    const first = siblings[0] === s.id;
    const before = siblings[siblings.indexOf(s.id) - 1];
    // What the model was given: the launch prompt for the run's first turn, the brief for a sub-agent's first; after that, the results of the calls of the turn before.
    const sent = !first ? undefined : parent?.kind === "subagent" ? state.subs.get(parent.id)?.started?.prompt : state.started?.prompt;
    const fed = before ? (tree.steps.get(before)?.children ?? []).filter((c) => ["tool", "subagent"].includes(tree.steps.get(c)?.kind ?? "")) : [];
    const texts = (t?.blocks ?? []).filter((b) => b.kind === "text");
    const thoughts = (t?.blocks ?? []).filter((b) => b.kind === "thinking");
    const calls = s.children.filter((c) => ["tool", "subagent"].includes(tree.steps.get(c)?.kind ?? ""));
    return (
      <div className="insp" aria-label="Details of the model turn">
        {head}
        <Facts rows={[["Model", t?.model], ["Stop reason", t?.stopReason], ...timing(s, tree), ["Time source", t?.tsSource === "estimated" ? "Estimated from the position in the log" : t?.tsSource === "observed" ? "When the server read the line" : undefined]]} />
        {sent ? (
          <PayloadView {...pv} title={parent?.kind === "subagent" ? "Prompt: the brief the sub-agent was given" : "Prompt, as sent at launch"} payload={sent} />
        ) : (
          <Section title="Prompt">
            {first ? (
              <p className="insp-none">The prompt of this turn was not recorded.</p>
            ) : (
              <>
                <p className="insp-none">The harness's log holds no prompt per turn: this turn carried on the conversation with the results of the {fed.length} {fed.length === 1 ? "call" : "calls"} of the turn before.</p>
                {fed.length > 0 && <StepList tree={tree} ids={fed} onSelect={onSelect} />}
              </>
            )}
          </Section>
        )}
        {texts.map((b, i) => (
          <PayloadView {...pv} key={`t${i}`} title={texts.length > 1 ? `Response (${i + 1} of ${texts.length})` : "Response"} payload={b.text} />
        ))}
        {t?.delta ? (
          <Section title="Response, as it arrives" actions={<StatusMark status="streaming" label="Streaming" />}>
            <pre className="insp-pre insp-live" tabIndex={0}>
              <Marked text={t.delta} query={query} />
              <span className="insp-caret" aria-hidden="true" />
            </pre>
          </Section>
        ) : texts.length === 0 ? (
          <Section title="Response">
            <p className="insp-none">{s.status === "streaming" ? "Nothing yet." : calls.length ? "No text: the turn only called tools." : "No text."}</p>
          </Section>
        ) : null}
        {thoughts.length > 0 ? (
          <details className="insp-raw insp-think">
            <summary>Reasoning ({thoughts.length})</summary>
            <div className="insp-raw-body">
              {thoughts.map((b, i) => (
                <PayloadView {...pv} key={`r${i}`} title={thoughts.length > 1 ? `Reasoning (${i + 1} of ${thoughts.length})` : "Reasoning"} payload={b.text} />
              ))}
            </div>
          </details>
        ) : (
          <p className="insp-none insp-note">No reasoning in the log: the harness did not expose any for this turn.</p>
        )}
        <Usage tokens={t?.usage} cost={t?.costUsd !== undefined ? fmtUsd(t.costUsd) : "unknown"} source={t?.costSource} note={s.costUsd !== undefined && t?.costUsd !== undefined && s.costUsd > t.costUsd ? `With the sub-agents this turn dispatched: ${fmtCost(s.costUsd, s.cost)}.` : undefined} />
        {calls.length > 0 && (
          <Section title={`Tool calls of this turn (${calls.length})`}>
            <StepList tree={tree} ids={calls} onSelect={onSelect} />
          </Section>
        )}
        <Raw events={[t]} />
      </div>
    );
  }

  if (s.kind === "tool" || s.kind === "subagent") {
    const c = state.calls.get(s.id);
    const sub = state.subs.get(s.id);
    const failed = !!c?.result?.isError;
    const notes = state.annotations.filter((a) => a.stepId === s.id);
    const duration = !c?.result ? (s.status === "streaming" ? `${fmtMs(stepDuration(s))} so far` : fmtMs(stepDuration(s))) : c.result.durationMs !== undefined || s.children.length ? fmtMs(stepDuration(s)) : "Not known: the harness logs this call only when it has ended";
    return (
      <div className="insp" aria-label={`Details of the ${s.kind === "tool" ? "tool call" : "sub-agent"}`}>
        {head}
        <Facts
          rows={[
            ["Tool", <span key="t">{s.name} {onFilter && s.name && <button type="button" className="insp-link" onClick={() => onFilter({ tool: s.name })}>only this tool</button>}</span>],
            ["Connector", <span key="c">{s.connector === BUILT_IN ? "Built-in (the harness's own tool)" : s.connector} {onFilter && s.connector && <button type="button" className="insp-link" onClick={() => onFilter({ connector: s.connector })}>only this connector</button>}</span>],
            ["Name on the connector", c?.call?.tool],
            ["Agent type", sub?.started?.agentType],
            ["Task", sub?.started?.description],
            ["Ended as", sub?.ended?.status],
            ["Model", sub?.ended?.model],
            ["Tool uses", sub?.ended?.toolUses !== undefined ? String(sub.ended.toolUses) : undefined],
            ...timing(s, tree, duration),
            ["Call id", s.id],
          ]}
        />
        {c?.result?.orphan && <p className="insp-cut">The log holds this result but not the call it answers.</p>}
        {!c?.result && c?.background && <p className="insp-cut">The call carries on in the background: what follows is not its final result.</p>}
        {notes.map((a) => (
          <p key={a.seq} className={`insp-cut${a.kind === "permission-denial" ? " insp-err" : ""}`}>
            {a.kind || "note"}: {a.text ?? ""}
          </p>
        ))}
        {failed && (
          <p className="insp-cut insp-err" role="status">
            The call failed. Its input is kept below, and the error is the result.
          </p>
        )}
        {s.kind === "subagent" && sub?.started?.prompt && <PayloadView {...pv} title="Brief: the prompt the sub-agent was given" payload={sub.started.prompt} />}
        <PayloadView {...pv} title="Input" payload={c?.call?.input} />
        {c?.result ? <PayloadView {...pv} title={failed ? "Error" : "Result"} payload={c.result.output} tone={failed ? "error" : undefined} /> : c?.background ? <PayloadView {...pv} title="Result so far" payload={c.background.output} /> : (
          <Section title="Result">
            <p className="insp-none">{s.status === "streaming" ? "The call is in progress." : "The run ended before the call was answered."}</p>
          </Section>
        )}
        {sub?.ended?.summary && (
          <Section title="Summary">
            <pre className="insp-pre" tabIndex={0}>
              <Marked text={sub.ended.summary} query={query} />
            </pre>
          </Section>
        )}
        {s.kind === "subagent" && <Usage title="Tokens and cost of the sub-agent's turns" tokens={s.tokens} tokenTotal={s.tokenTotal} cost={fmtCost(s.costUsd, s.cost)} />}
        {s.children.length > 0 && (
          <Section title={`Steps of the sub-agent (${s.size})`}>
            <StepList tree={tree} ids={s.children} onSelect={onSelect} />
          </Section>
        )}
        <Raw events={[c?.call, c?.background, c?.result, sub?.started, sub?.ended]} />
      </div>
    );
  }

  if (s.kind === "human") {
    const h = state.humans.get(s.id.slice("human:".length));
    const inboxId = inboxIdOfNode(s.id);
    // The request as it waits in the inbox now: its outcomes are offered here too. A step of an earlier round has none.
    const item = !h?.response && inboxId ? inbox?.items.find((i) => i.id === inboxId && (!i.node || i.node === s.id)) : undefined;
    return (
      <div className="insp" aria-label="Details of the human request">
        {head}
        <Facts
          rows={[
            ["Kind", h?.request?.kind ?? h?.response?.kind],
            ["State", h?.response ? "Decided" : "Waiting on a person"],
            ["Options", Array.isArray(h?.request?.options) ? h.request.options.join(", ") : undefined],
            ["Answer", h?.response?.answer],
            ["Answered by", h?.response?.actor],
            // A request that is still open can be decided below, or in the inbox with its context beside it.
            ["Inbox", !h?.response && inboxId ? <Link to={inboxPath(inboxId)}>{item ? "Open in the inbox" : "Decide in the inbox"}</Link> : undefined],
            ...timing(s, tree),
          ]}
        />
        {item && inbox && (
          <Section title="Decide">
            {/* "Open work item" leads away from the run; the header already links there. */}
            <ItemActions key={s.id} item={item} busy={inbox.busy.has(item.id)} onAct={inbox.onAct} skip={["open"]} />
          </Section>
        )}
        {h?.request?.prompt && (
          <Section title="Request">
            <pre className="insp-pre" tabIndex={0}>
              <Marked text={h.request.prompt} query={query} />
            </pre>
          </Section>
        )}
        <Raw events={[h?.request, h?.response]} />
      </div>
    );
  }

  const note = state.annotations.find((a) => `note:${a.seq}` === s.id);
  return (
    <div className="insp" aria-label="Details of the note">
      {head}
      <Facts rows={[["Kind", note?.kind], ["At", s.startMs !== undefined ? `${fmtClock(s.startMs)} UTC` : undefined]]} />
      <Section title="Text" actions={<CopyButton text={note?.text ?? ""} />}>
        <pre className="insp-pre" tabIndex={0}>
          <Marked text={note?.text ?? ""} query={query} />
        </pre>
      </Section>
      <Raw events={[note]} />
    </div>
  );
}

/** Tokens by type and cost, saying what the figures cover. */
function Usage({ title = "Tokens and cost", tokens, tokenTotal, cost, source, covers, note }: { title?: string; tokens?: TokenUsage; tokenTotal?: number; cost: string; source?: string; covers?: string; note?: string }) {
  return (
    <Section title={title}>
      {tokens ? (
        <dl className="insp-facts insp-tokens">
          {tokenParts(tokens).map((p) => (
            <div key={p.label}>
              <dt>{p.label}</dt>
              <dd title={p.value.toLocaleString("en-US")}>{fmtTokens(p.value)}</dd>
            </div>
          ))}
        </dl>
      ) : tokenTotal !== undefined ? (
        <p className="insp-none">{fmtTokens(tokenTotal)} tokens in all; the harness gave no split by type.</p>
      ) : (
        <p className="insp-none">The harness reported no tokens here.</p>
      )}
      <Facts
        rows={[
          ["Cost", cost],
          ["Cost source", source === "reported" ? "Reported by the harness" : source === "computed" ? "Computed from the tokens and the model's price" : source === "unknown" ? "Unknown: no price for this model" : undefined],
          ["Covers", covers],
        ]}
      />
      {note && <p className="insp-none insp-note">{note}</p>}
    </Section>
  );
}
