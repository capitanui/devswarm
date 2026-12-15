import { useCallback, useEffect, useMemo, useState } from "react";
import {
  fetchAgent,
  fetchSettings,
  fetchVersion,
  ktok,
  lineDiff,
  patchLaunch,
  pct,
  restoreAgent,
  saveAgent,
  usd,
  type AgentDetail,
  type AgentSummary,
  type Insight,
  type SettingsPayload,
  type Stats,
} from "../agentSettingsTypes";
import { discardMessage, dirtySections, useUnsaved } from "../settings/settingsModel";
import { Markdown } from "./Markdown";
import { timeAgo } from "./timeAgo";

interface Props {
  onToast: (text: string, kind: "ok" | "err") => void;
}

type SortKey = "cost" | "runs" | "name" | "hit" | "prompt";

const SEV_TONE: Record<Insight["severity"], string> = { high: "bad", medium: "warn", low: "neutral" };

function Sev({ s }: { s: Insight["severity"] | null }) {
  if (!s) return null;
  return <span className={`vchip vchip-${SEV_TONE[s]}`}>{s === "high" ? "High" : s === "medium" ? "Medium" : "Low"}</span>;
}

function hitTone(r: number, measured: number): string {
  if (!measured) return "neutral";
  return r >= 0.85 ? "ok" : r >= 0.7 ? "warn" : "bad";
}

function StatsLine({ st }: { st: Stats }) {
  if (!st.runs) return <span className="faint">No runs in 30 days</span>;
  return (
    <span className="as-stats">
      <span>{st.runs} runs</span>
      <span>{usd(st.costUsd)} total</span>
      <span>{usd(st.avgCostUsd)}/run</span>
      <span className={`vchip vchip-${hitTone(st.cacheHitRatio, st.measured)}`}>cache {pct(st.cacheHitRatio)}</span>
      <span>{ktok(st.avgCacheWritePerRun)} written/run</span>
      <span>{ktok(st.avgOutputPerRun)} out/run</span>
      {st.failed > 0 && <span className="vchip vchip-bad">{st.failed} failed</span>}
      {st.budgetStops > 0 && <span className="vchip vchip-bad">{st.budgetStops} at cap</span>}
    </span>
  );
}

/** Settings → Agents: every agent's prompt, tools and launch policy, with cost/cache per version. */
export function AgentSettings({ onToast }: Props) {
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortKey>("cost");
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchSettings()
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);

  const rows = useMemo(() => {
    const list = (data?.agents ?? []).filter((a) => !q || `${a.name} ${a.description}`.toLowerCase().includes(q.toLowerCase()));
    const by: Record<SortKey, (a: AgentSummary, b: AgentSummary) => number> = {
      cost: (a, b) => b.stats.costUsd - a.stats.costUsd,
      runs: (a, b) => b.stats.runs - a.stats.runs,
      name: (a, b) => a.name.localeCompare(b.name),
      hit: (a, b) => (a.stats.measured ? a.stats.cacheHitRatio : 2) - (b.stats.measured ? b.stats.cacheHitRatio : 2),
      prompt: (a, b) => b.promptTokens - a.promptTokens,
    };
    return [...list].sort((a, b) => by[sort](a, b) || a.name.localeCompare(b.name));
  }, [data, q, sort]);

  if (error && !data)
    return (
      <div className="view-scroll">
        <div className="banner banner-error">Agent settings: {error}</div>
      </div>
    );
  if (!data)
    return (
      <div className="view-scroll">
        <p className="faint">
          <span className="spinner" /> Loading…
        </p>
      </div>
    );

  const g = data.global;
  return (
    <div className="view-scroll">
      <div className="as-overview">
        <div className="as-kpi">
          <span className="as-kpi-v">{usd(g.stats.costUsd)}</span>
          <span className="as-kpi-l">last 30 days · {g.stats.runs} runs</span>
        </div>
        <div className="as-kpi">
          <span className={`as-kpi-v text-${hitTone(g.stats.cacheHitRatio, g.stats.measured)}`}>{pct(g.stats.cacheHitRatio)}</span>
          <span className="as-kpi-l">input served from cache</span>
        </div>
        <div className="as-kpi">
          <span className="as-kpi-v">{ktok(g.stats.cacheWriteTokens)}</span>
          <span className="as-kpi-l">tokens written to cache (1.25× price)</span>
        </div>
        <div className="as-kpi">
          <span className="as-kpi-v">{ktok(g.stats.outputTokens)}</span>
          <span className="as-kpi-l">output tokens (5× input price)</span>
        </div>
        <div className="as-kpi">
          <span className="as-kpi-v">{ktok(g.promptTokens)}</span>
          <span className="as-kpi-l">prompt tokens across {data.agents.filter((a) => a.hasDefinition).length} agents</span>
        </div>
      </div>
      {g.params.length > 0 && (
        <div className="as-params">
          <strong>Parameter Candidates</strong>
          <span className="faint">Values repeated across prompts that could become one setting:</span>
          {g.params.map((p) => (
            <span key={p.param} className="pill pill-label" title={p.label}>
              <code>{p.param}</code> {p.label} · {p.occurrences}× in {p.agents} agents
            </span>
          ))}
        </div>
      )}

      <div className="pool-toolbar">
        <input className="input pool-search" placeholder="Filter agents…" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="pool-ctl">
          Sort
          <select className="select" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
            <option value="cost">Cost (30d)</option>
            <option value="runs">Runs</option>
            <option value="hit">Cache Hit (Lowest)</option>
            <option value="prompt">Prompt Size</option>
            <option value="name">Name</option>
          </select>
        </label>
        <button className="btn btn-ghost btn-sm" onClick={load}>
          Refresh
        </button>
        <span className="pool-count">{rows.length} agents</span>
      </div>

      <div className="as-table-wrap">
        <table className="rtable as-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th>Model</th>
              <th>Effort</th>
              <th>Cap</th>
              <th>Tools</th>
              <th>Prompt</th>
              <th>Runs</th>
              <th>Cost</th>
              <th>$/Run</th>
              <th>Cache</th>
              <th>Top Suggestion</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.name} className={a.hasDefinition ? "as-row" : "as-row as-nodef"} onClick={() => a.hasDefinition && setOpen(a.name)}>
                <td>
                  <strong>{a.name}</strong>
                  {!a.hasDefinition && <span className="faint"> · no definition</span>}
                </td>
                <td>{a.model ?? <span className="faint">{a.hasDefinition ? "inherit" : a.family}</span>}</td>
                <td>{a.effort}</td>
                <td>{a.budgetUsd ? `$${a.budgetUsd}` : "—"}</td>
                <td title={a.toolGroups.map((x) => `${x.group}: ${x.count}`).join("\n")}>{a.tools || "—"}</td>
                <td>{a.promptTokens ? ktok(a.promptTokens) : "—"}</td>
                <td>{a.stats.runs || "—"}</td>
                <td>{a.stats.runs ? usd(a.stats.costUsd) : "—"}</td>
                <td>{a.stats.measured ? usd(a.stats.avgCostUsd) : "—"}</td>
                <td>
                  {a.stats.measured ? <span className={`vchip vchip-${hitTone(a.stats.cacheHitRatio, a.stats.measured)}`}>{pct(a.stats.cacheHitRatio)}</span> : "—"}
                </td>
                <td className="as-top">
                  {a.topInsight ? (
                    <>
                      <Sev s={a.topSeverity} /> {a.topInsight}
                      {a.insightCount > 1 && <span className="faint"> +{a.insightCount - 1}</span>}
                    </>
                  ) : (
                    <span className="faint">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {open && (
        <AgentDrawer
          name={open}
          onClose={() => setOpen(null)}
          onChanged={load}
          onToast={onToast}
        />
      )}
    </div>
  );
}

type DTab = "overview" | "prompt" | "tools" | "versions";

function AgentDrawer({ name, onClose, onChanged, onToast }: { name: string; onClose: () => void; onChanged: () => void; onToast: Props["onToast"] }) {
  const [d, setD] = useState<AgentDetail | null>(null);
  const [tab, setTab] = useState<DTab>("overview");
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchAgent(name)
      .then((x) => {
        setD(x);
        setErr(null);
      })
      .catch((e) => setErr((e as Error).message));
  }, [name]);
  useEffect(load, [load]);
  /** True when nothing is being edited, or the person agrees to discard it. */
  const mayLeave = useCallback(() => !dirtySections().includes("agents") || window.confirm(discardMessage(`The prompt of ${name}`)), [name]);
  const close = useCallback(() => {
    if (mayLeave()) onClose();
  }, [mayLeave, onClose]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [close]);

  const changed = () => {
    load();
    onChanged();
  };

  return (
    <div className="drawer-overlay" onClick={close}>
      <aside className="drawer as-drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <div className="drawer-key-row">
              <span className="card-key">{name}</span>
              {d && (
                <>
                  <span className="pill pill-label">{d.policy.model}</span>
                  <span className="pill pill-label" title="Prompt version (content hash)">
                    v {d.version.slice(0, 7)}
                  </span>
                </>
              )}
            </div>
            <h2 className="drawer-title as-desc">{d?.description ?? ""}</h2>
            {d && (
              <div className="drawer-sub">
                <code>{d.file}</code>
                <span>· edited {timeAgo(d.mtime)}</span>
                <span>· ~{ktok(d.promptTokens)} tokens</span>
              </div>
            )}
            <div className="as-tabs">
              {(["overview", "prompt", "tools", "versions"] as DTab[]).map((t) => (
                <button key={t} className={`as-tab${tab === t ? " is-on" : ""}`} onClick={() => t !== tab && mayLeave() && setTab(t)}>
                  {t === "overview" ? "Overview" : t === "prompt" ? "Prompt" : t === "tools" ? `Tools (${d?.tools.length ?? "…"})` : `Versions (${d?.versions.length ?? "…"})`}
                </button>
              ))}
            </div>
          </div>
          <button className="drawer-close" onClick={close} aria-label="Close">
            ×
          </button>
        </header>
        <div className="drawer-body">
          {err && <div className="banner banner-error">{err}</div>}
          {!d ? (
            <p className="faint">
              <span className="spinner" /> Loading…
            </p>
          ) : tab === "overview" ? (
            <Overview d={d} onToast={onToast} onChanged={changed} />
          ) : tab === "prompt" ? (
            <PromptTab d={d} onToast={onToast} onChanged={changed} />
          ) : tab === "tools" ? (
            <ToolsTab d={d} />
          ) : (
            <VersionsTab d={d} onToast={onToast} onChanged={changed} />
          )}
        </div>
      </aside>
    </div>
  );
}

function Overview({ d, onToast, onChanged }: { d: AgentDetail; onToast: Props["onToast"]; onChanged: () => void }) {
  const [effort, setEffort] = useState(d.policy.effort.value);
  const [budget, setBudget] = useState(String(d.policy.budget.value));
  useEffect(() => {
    setEffort(d.policy.effort.value);
    setBudget(String(d.policy.budget.value));
  }, [d.policy.effort.value, d.policy.budget.value]);
  const saveLaunch = (patch: { effort?: string | null; budgetUsd?: number | null }) =>
    patchLaunch(d.name, patch)
      .then(() => {
        onToast(`${d.name}: launch settings saved`, "ok");
        onChanged();
      })
      .catch((e) => onToast(`Save failed: ${(e as Error).message}`, "err"));
  return (
    <>
      <section className="as-section">
        <h4 className="plan-subhead">Last 30 Days</h4>
        <StatsLine st={d.stats} />
      </section>

      <section className="as-section">
        <h4 className="plan-subhead">Suggestions ({d.insights.length})</h4>
        {d.insights.length === 0 ? (
          <p className="faint">Nothing to improve from the data so far.</p>
        ) : (
          <ul className="as-insights">
            {d.insights.map((i) => (
              <li key={i.code}>
                <div className="as-insight-head">
                  <Sev s={i.severity} />
                  <strong>{i.title}</strong>
                  {i.savingUsd ? <span className="faint">≈ {usd(i.savingUsd)}/month</span> : null}
                </div>
                <p>{i.detail}</p>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="as-section">
        <h4 className="plan-subhead">Launch Policy</h4>
        <dl className="kv-grid">
          {d.harnessChoice && (
            <div className="kv-row">
              <dt>Harness</dt>
              <dd>
                <span className="kv-note">
                  <strong>{d.harnessChoice.displayName}</strong> <span className="faint">({d.harnessChoice.source})</span>
                  {!d.harnessChoice.available && <span className="vchip vchip-bad"> not installed</span>}
                  {d.harnessChoice.fallbacks.length > 0 && <span> · falls back to {d.harnessChoice.fallbacks.join(", then ")} on a transient failure, as a fresh run</span>}
                  {d.harnessChoice.fallbacks.length === 0 && <span className="faint"> · no fallback</span>}
                </span>
                {d.harnessChoice.skipped.map((s) => (
                  <div className="faint" key={s.harness}>
                    {s.harness} passed over: {s.reason}
                  </div>
                ))}
                {d.harnessChoice.refusal && <div className="banner banner-error">{d.harnessChoice.refusal}</div>}
                <div className="faint">Set under Settings → Harnesses (per agent), or as `harness:` / `fallbacks:` in the definition.</div>
              </dd>
            </div>
          )}
          <div className="kv-row">
            <dt>Model</dt>
            <dd>
              <span className="kv-note">
                {d.policy.model}{" "}
                <span className="faint">(tier {d.tier}; the tier is set in the definition's frontmatter, the model per tier in config harnesses)</span>
              </span>
            </dd>
          </div>
          <div className="kv-row">
            <dt>Effort</dt>
            <dd>
              <span className="as-inline">
                <select className="select" value={effort} onChange={(e) => setEffort(e.target.value)}>
                  {["default", "low", "medium", "high", "xhigh", "max"].map((x) => (
                    <option key={x} value={x}>
                      {x}
                    </option>
                  ))}
                </select>
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={effort === d.policy.effort.value}
                  onClick={() => saveLaunch({ effort: effort === "default" ? null : effort })}
                >
                  Save
                </button>
                <span className="faint">{d.policy.effort.source}</span>
              </span>
            </dd>
          </div>
          <div className="kv-row">
            <dt>Cost Cap</dt>
            <dd>
              <span className="as-inline">
                $<input className="input as-num" value={budget} onChange={(e) => setBudget(e.target.value)} />
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={budget === String(d.policy.budget.value) || !Number.isFinite(Number(budget))}
                  onClick={() => saveLaunch({ budgetUsd: Number(budget) })}
                >
                  Save
                </button>
                <span className="faint">{d.policy.budget.source} · 0 = no cap</span>
              </span>
              {d.policy.budgetEnforcedBy === "engine" && (
                <div className="faint">Enforced by the swarm, not by the harness: cost is computed from the tokens the run reports and the price table of the harness.</div>
              )}
            </dd>
          </div>
          {d.policy.timeoutMinutes !== undefined && (
            <div className="kv-row">
              <dt>Time Limit</dt>
              <dd>
                <span className="kv-note">
                  {d.policy.timeoutMinutes} min <span className="faint">(wall clock; the swarm stops the run after it — config runs.timeoutMinutes)</span>
                </span>
              </dd>
            </div>
          )}
          {d.policy.isolation && (
            <div className="kv-row">
              <dt>Tool Isolation</dt>
              <dd>
                <span className="kv-note">
                  <span className={`vchip vchip-${d.policy.isolation.level === "per-tool" ? "ok" : "bad"}`}>{d.policy.isolation.level}</span> {d.policy.isolation.note}
                </span>
              </dd>
            </div>
          )}
          {d.policy.guard && d.policy.guard.length > 0 && (
            <div className="kv-row">
              <dt>Permissions</dt>
              <dd>
                {d.policy.guard.map((g) => (
                  <div className="kv-note" key={g}>
                    {g}
                  </div>
                ))}
              </dd>
            </div>
          )}
          {d.policy.warnings && d.policy.warnings.length > 0 && (
            <div className="kv-row">
              <dt>Limits Of This Harness</dt>
              <dd>
                {d.policy.warnings.map((w) => (
                  <div className="kv-note" key={w}>
                    {w}
                  </div>
                ))}
              </dd>
            </div>
          )}
          <div className="kv-row">
            <dt>Fallback</dt>
            <dd>
              <span className="kv-note">{d.policy.fallbackModel ?? "none"}</span>
            </dd>
          </div>
          <div className="kv-row">
            <dt>MCP Servers</dt>
            <dd>
              <span className="kv-note">{d.policy.mcpServers.join(", ") || "none"}</span>
            </dd>
          </div>
          <div className="kv-row">
            <dt>Command</dt>
            <dd>
              <code className="as-cmd">{d.harnessChoice && d.harnessChoice.id !== "claude-code" ? `${d.harnessChoice.id} ${d.policy.args.join(" ")}` : `claude -p … ${d.policy.args.join(" ")}`}</code>
            </dd>
          </div>
        </dl>
      </section>
      {d.literals.length > 0 && (
        <section className="as-section">
          <h4 className="plan-subhead">Parameter Candidates</h4>
          <div className="tag-row">
            {d.literals.map((l) => (
              <span key={l.code} className="pill pill-label">
                {l.label} ×{l.count} → <code>{l.param}</code>
              </span>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function PromptTab({ d, onToast, onChanged }: { d: AgentDetail; onToast: Props["onToast"]; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(d.raw);
  const [note, setNote] = useState("");
  const [showDiff, setShowDiff] = useState(false);
  const [busy, setBusy] = useState(false);
  // "" = the canonical source; a harness id or "inline" = what is rendered from it.
  const [view, setView] = useState("");
  const previews: Array<[string, string]> = [
    ...Object.entries(d.rendered ?? {}).flatMap(([h, r]) => (r ? [[h, r.content] as [string, string]] : [])),
    ...(d.inline ? [["inline", d.inline.prompt] as [string, string]] : []),
  ];
  const preview = previews.find(([id]) => id === view);
  const notConnected = Object.values(d.rendered ?? {}).find((r) => r)?.missingRequired ?? [];
  useEffect(() => {
    if (!editing) setText(d.raw);
  }, [d.raw, editing]);
  const dirty = text !== d.raw;
  // The Settings page marks the section and asks before a move away discards the edit; the drawer asks before it closes.
  useUnsaved("agents", "prompt", editing && dirty);
  const save = () => {
    setBusy(true);
    saveAgent(d.name, text, note.trim() || undefined)
      .then((r) => {
        onToast(r.unchanged ? "No changes" : `${d.name} saved as v ${r.version.slice(0, 7)} — new runs use it`, "ok");
        setEditing(false);
        setNote("");
        setShowDiff(false);
        onChanged();
      })
      .catch((e) => onToast(`Save refused: ${(e as Error).message}`, "err"))
      .finally(() => setBusy(false));
  };
  if (!editing)
    return (
      <>
        <div className="as-bar">
          <span className="faint">
            Frontmatter: {Object.entries(d.frontmatter)
              .filter(([k]) => k !== "description" && k !== "tools")
              .map(([k, v]) => `${k}: ${v}`)
              .join(" · ")}
          </span>
          <span className="rv-actions-spacer" />
          <select className="input" value={view} onChange={(e) => setView(e.target.value)} title="The source, or what is rendered from it for a harness">
            <option value="">Source</option>
            {previews.map(([id]) => (
              <option key={id} value={id}>
                Rendered: {id}
              </option>
            ))}
          </select>
          <button className="btn btn-primary btn-sm" onClick={() => setEditing(true)}>
            Edit
          </button>
        </div>
        {notConnected.length > 0 && (
          <p className="faint">
            Required capabilities not connected: {notConnected.join(", ")} — the engine does not dispatch this agent ({d.onMissing}).
          </p>
        )}
        {preview ? (
          <textarea className="textarea mono-area as-editor" value={preview[1]} readOnly spellCheck={false} />
        ) : (
          <div className="as-prompt">
            <Markdown source={d.body} />
          </div>
        )}
      </>
    );
  return (
    <>
      <p className="faint">
        Edit the whole definition (frontmatter included). It is harness-neutral: a model tier (fast, standard, reasoning), abilities and
        capabilities instead of a model and tool names, and {"{{placeholders}}"} for environment values. Saving creates a new version; the
        previous one stays restorable, the harness files are rendered again, and new runs use the new version. The id must stay the same.
      </p>
      <textarea className="textarea mono-area as-editor" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      <div className="as-bar">
        <input className="input" placeholder="What changed? (optional, kept with the version)" value={note} onChange={(e) => setNote(e.target.value)} />
        <button className="btn btn-ghost btn-sm" disabled={!dirty} onClick={() => setShowDiff((v) => !v)}>
          {showDiff ? "Hide Diff" : "Show Diff"}
        </button>
        <button
          className="btn btn-ghost btn-sm"
          onClick={() => {
            setEditing(false);
            setText(d.raw);
          }}
        >
          Cancel
        </button>
        <button className="btn btn-primary btn-sm" disabled={!dirty || busy} onClick={save}>
          Save Version
        </button>
      </div>
      {showDiff && dirty && <Diff a={d.raw} b={text} />}
    </>
  );
}

function Diff({ a, b }: { a: string; b: string }) {
  const lines = useMemo(() => lineDiff(a, b), [a, b]);
  // Show changed lines with 2 lines of context.
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (l.op !== " ") for (let k = i - 2; k <= i + 2; k++) keep.add(k);
  });
  const added = lines.filter((l) => l.op === "+").length;
  const removed = lines.filter((l) => l.op === "-").length;
  if (!added && !removed) return <p className="faint">No differences.</p>;
  let last = -1;
  return (
    <div className="as-diff">
      <div className="faint">
        <span className="rv-add">+{added}</span> <span className="rv-del">−{removed}</span>
      </div>
      <pre>
        {lines.map((l, i) => {
          if (!keep.has(i)) return null;
          const gap = last >= 0 && i > last + 1;
          last = i;
          return (
            <span key={i}>
              {gap && <span className="as-diff-gap">⋯{"\n"}</span>}
              <span className={l.op === "+" ? "as-diff-add" : l.op === "-" ? "as-diff-del" : ""}>
                {l.op} {l.text}
                {"\n"}
              </span>
            </span>
          );
        })}
      </pre>
    </div>
  );
}

function ToolsTab({ d }: { d: AgentDetail }) {
  const used = d.toolUse.counts;
  const short = (t: string) => t.replace(/^mcp__.+?__/, "");
  const extra = Object.entries(used).filter(([t]) => !d.tools.includes(t));
  return (
    <>
      <p className="faint">
        Calls counted in the last {d.toolUse.runsScanned} run log{d.toolUse.runsScanned === 1 ? "" : "s"}. Every listed tool's schema is part of
        each request's prefix, so tools that are never used only add cost. The list is rendered from the definition's abilities and
        capabilities (Prompt tab) and the connectors that provide them.
      </p>
      {d.toolGroups.map((g) => (
        <section key={g.group} className="as-section">
          <h4 className="plan-subhead">
            {g.group} ({g.tools.length})
          </h4>
          <div className="as-tools">
            {g.tools.map((t) => {
              const full = d.tools.find((x) => x === t || short(x) === t) ?? t;
              const n = used[full] ?? 0;
              return (
                <span key={t} className={`as-tool${n ? "" : d.toolUse.runsScanned >= 3 ? " is-unused" : ""}`} title={full}>
                  <code>{t}</code>
                  <span className="as-tool-n">{n ? `${n}×` : "unused"}</span>
                </span>
              );
            })}
          </div>
        </section>
      ))}
      {extra.length > 0 && (
        <section className="as-section">
          <h4 className="plan-subhead">Used but Not Listed</h4>
          <div className="as-tools">
            {extra.map(([t, n]) => (
              <span key={t} className="as-tool">
                <code>{short(t)}</code>
                <span className="as-tool-n">{n}×</span>
              </span>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function VersionsTab({ d, onToast, onChanged }: { d: AgentDetail; onToast: Props["onToast"]; onChanged: () => void }) {
  const [diffOf, setDiffOf] = useState<{ v: string; content: string } | null>(null);
  const view = (v: string) =>
    fetchVersion(d.name, v)
      .then((x) => setDiffOf({ v, content: x.content }))
      .catch((e) => onToast(`Load failed: ${(e as Error).message}`, "err"));
  const restore = (v: string) => {
    if (!window.confirm(`Make version ${v.slice(0, 7)} the current ${d.name} prompt? New runs will use it.`)) return;
    restoreAgent(d.name, v)
      .then(() => {
        onToast(`${d.name} restored to ${v.slice(0, 7)}`, "ok");
        setDiffOf(null);
        onChanged();
      })
      .catch((e) => onToast(`Restore failed: ${(e as Error).message}`, "err"));
  };
  return (
    <>
      <p className="faint">
        A version is the file's content hash. Runs record the version they started with, so cost and cache figures compare versions directly.
      </p>
      <table className="rtable as-vtable">
        <thead>
          <tr>
            <th>Version</th>
            <th>Saved</th>
            <th>Note</th>
            <th>Runs</th>
            <th>$/Run</th>
            <th>Cache</th>
            <th>Out/Run</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {d.versions.map((v) => (
            <tr key={`${v.version}-${v.savedAt}`}>
              <td>
                <code>{v.version.slice(0, 7)}</code> {v.current && <span className="pill rv-me">Current</span>}
              </td>
              <td>{timeAgo(v.savedAt)}</td>
              <td>
                {v.note ?? <span className="faint">{v.source}</span>}
              </td>
              <td>{v.stats.runs || "—"}</td>
              <td>{v.stats.measured ? usd(v.stats.avgCostUsd) : "—"}</td>
              <td>{v.stats.measured ? pct(v.stats.cacheHitRatio) : "—"}</td>
              <td>{v.stats.measured ? ktok(v.stats.avgOutputPerRun) : "—"}</td>
              <td className="as-vact">
                {!v.current && (
                  <>
                    <button className="link-btn" onClick={() => view(v.version)}>
                      Diff
                    </button>{" "}
                    <button className="link-btn" onClick={() => restore(v.version)}>
                      Restore
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
          {d.untrackedStats && (
            <tr>
              <td colSpan={3} className="faint">
                Runs before version tracking
              </td>
              <td>{d.untrackedStats.runs}</td>
              <td>{d.untrackedStats.measured ? usd(d.untrackedStats.avgCostUsd) : "—"}</td>
              <td>{d.untrackedStats.measured ? pct(d.untrackedStats.cacheHitRatio) : "—"}</td>
              <td>{d.untrackedStats.measured ? ktok(d.untrackedStats.avgOutputPerRun) : "—"}</td>
              <td />
            </tr>
          )}
        </tbody>
      </table>
      {d.git.length > 0 && (
        <section className="as-section">
          <h4 className="plan-subhead">Git History</h4>
          <ul className="as-git">
            {d.git.map((c) => (
              <li key={c.commit}>
                <code>{c.commit}</code> {c.subject} <span className="faint">· {timeAgo(c.date)}</span>{" "}
                <button className="link-btn" onClick={() => view(c.commit)}>
                  Diff
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {diffOf && (
        <section className="as-section">
          <h4 className="plan-subhead">
            <code>{diffOf.v.slice(0, 7)}</code> → current
          </h4>
          <Diff a={diffOf.content} b={d.raw} />
        </section>
      )}
    </>
  );
}
