import { useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import "./cost.css";
import { SeriesKey } from "./chartBits";
import { CostFiltersBar } from "./CostFilters";
import { CumulativeChart } from "./CumulativeChart";
import { fmtMetric, fmtSpan, fmtTokens, fmtUsd, kindLabel, tokenSplit } from "./format";
import {
  OTHER_COLOR,
  SERIES_COLOR,
  TOTAL_KEY,
  applyFacets,
  assignSlots,
  buildSeries,
  facetOptions,
  inPeriod,
  metricValue,
  modelOptionLabel,
  dataDomain,
} from "./model";
import { RunsChart } from "./RunsChart";
import { RunTable } from "./RunTable";
import { DEFAULT_FILTERS, type CostFilters, type CostRow, type Metric, type SeriesDef } from "./types";
import { useCostSeries } from "./useCostSeries";

const MIN_PROJECTION_MS = 6 * 3_600_000;
const STORAGE_KEY = "swarm.costExplorer.filters.v1";

function loadFilters(): CostFilters {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_FILTERS;
    const p = JSON.parse(raw) as Partial<CostFilters>;
    const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    return {
      period: p.period === "24h" || p.period === "7d" || p.period === "30d" || p.period === "all" ? p.period : DEFAULT_FILTERS.period,
      agents: arr(p.agents),
      models: arr(p.models),
      kinds: arr(p.kinds),
      q: typeof p.q === "string" ? p.q : "",
      metric: p.metric === "tokens" ? "tokens" : "usd",
    };
  } catch {
    return DEFAULT_FILTERS;
  }
}

/**
 * Cost Explorer — where agent spend goes. Filters (period, agent, model, kind, target, $↔tokens)
 * scope a summary strip, a cumulative chart, a per-run chart, spend by agent and a sortable run table.
 */
export function CostExplorer(props: { onOpenRun?: (runId: string) => void }) {
  const { onOpenRun } = props;
  const data = useCostSeries();
  const [filters, setFilters] = useState<CostFilters>(loadFilters);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(filters));
    } catch {
      /* storage unavailable — filters just won't persist */
    }
  }, [filters]);
  // Re-anchor the window whenever fresh data lands.
  useEffect(() => setNow(Date.now()), [data.loadedAt]);

  const all = data.rows;
  const slots = useMemo(() => assignSlots(all), [all]);
  const periodRows = useMemo(() => inPeriod(all, filters.period, now), [all, filters.period, now]);
  const rows = useMemo(() => applyFacets(periodRows, filters), [periodRows, filters]);
  const series = useMemo(() => buildSeries(rows, slots), [rows, slots]);

  const agentOptions = useMemo(() => facetOptions(applyFacets(periodRows, filters, "agents"), "agents", (v) => v), [periodRows, filters]);
  const modelOptions = useMemo(() => facetOptions(applyFacets(periodRows, filters, "models"), "models", modelOptionLabel), [periodRows, filters]);
  const kindOptions = useMemo(() => facetOptions(applyFacets(periodRows, filters, "kinds"), "kinds", kindLabel), [periodRows, filters]);

  // The period only filters; the time axis fits the filtered runs.
  const [t0, t1] = useMemo(() => dataDomain(rows, now), [rows, now]);

  const colorOf = useCallback((agentName: string) => (slots.has(agentName) ? SERIES_COLOR(slots.get(agentName)!) : OTHER_COLOR), [slots]);

  const toggleSeries = (key: string, isolate: boolean) =>
    setHidden((h) => {
      const keys = series.map((s) => s.key);
      if (isolate) {
        const onlyThis = keys.every((k) => (k === key ? !h.has(k) : h.has(k)));
        return onlyThis ? new Set() : new Set(keys.filter((k) => k !== key));
      }
      const next = new Set(h);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const hiddenNow = new Set([...hidden].filter((k) => series.some((s) => s.key === k)));

  const reset = () => setFilters({ ...DEFAULT_FILTERS, period: filters.period, metric: filters.metric });
  const toggleAgent = (name: string) =>
    setFilters((f) => ({ ...f, agents: f.agents.includes(name) ? f.agents.filter((a) => a !== name) : [...f.agents, name] }));

  const metricWord = filters.metric === "usd" ? "Cost" : "Tokens";

  return (
    <section className={`cost-root${data.refreshing ? " is-refreshing" : ""}`} aria-label="Cost Explorer">
      <header className="cost-head">
        <h2>Cost Explorer</h2>
        <span className="cost-meta">
          {data.status === "ready" && `${all.length} ${all.length === 1 ? "run" : "runs"} with usage retained`}
          {data.error && data.status === "ready" && <span className="cost-warnline"> · Refresh failed ({data.error})</span>}
        </span>
        <button type="button" className="cost-link" onClick={data.reload} disabled={data.refreshing}>
          {data.refreshing ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      {data.status === "loading" && <div className="cost-empty">Loading usage…</div>}
      {data.status === "unavailable" && (
        <div className="cost-empty">Cost data isn't available yet. This server doesn't expose the usage series endpoint.</div>
      )}
      {data.status === "error" && (
        <div className="cost-empty">
          Couldn't load usage ({data.error}).{" "}
          <button type="button" className="cost-link" onClick={data.reload}>
            Try Again
          </button>
        </div>
      )}
      {data.status === "ready" && all.length === 0 && (
        <div className="cost-empty">No runs have reported usage yet. Costs show up here as soon as an agent run finishes.</div>
      )}

      {data.status === "ready" && all.length > 0 && (
        <>
          <CostFiltersBar
            filters={filters}
            onChange={setFilters}
            agentOptions={agentOptions}
            modelOptions={modelOptions}
            kindOptions={kindOptions}
            onReset={reset}
          />

          <Summary rows={rows} now={now} />

          {rows.length === 0 ? (
            <div className="cost-empty">
              No runs match these filters.{" "}
              <button type="button" className="cost-link" onClick={reset}>
                Clear Filters
              </button>
            </div>
          ) : (
            <>
              <Legend series={series} hidden={hiddenNow} onToggle={toggleSeries} onShowAll={() => setHidden(new Set())} />
              <div className="cost-charts">
                <figure className="cost-card">
                  <figcaption>
                    <span className="cost-card-title">Cumulative {metricWord}</span>
                    <span className="cost-card-sub">Running total over the period</span>
                  </figcaption>
                  <CumulativeChart rows={rows} series={series} slots={slots} metric={filters.metric} t0={t0} t1={t1} hidden={hiddenNow} />
                </figure>
                <figure className="cost-card">
                  <figcaption>
                    <span className="cost-card-title">{metricWord} Per Run</span>
                    <span className="cost-card-sub">Each mark is one run{onOpenRun ? "; click to open it" : ""}</span>
                  </figcaption>
                  <RunsChart
                    rows={rows}
                    series={series}
                    slots={slots}
                    metric={filters.metric}
                    t0={t0}
                    t1={t1}
                    hidden={hiddenNow}
                    onOpenRun={onOpenRun}
                  />
                </figure>
              </div>

              <SpendByAgent rows={rows} metric={filters.metric} colorOf={colorOf} selected={filters.agents} onToggle={toggleAgent} />

              <div className="cost-card cost-card-table">
                <div className="cost-card-title">Runs</div>
                <RunTable rows={rows} colorOf={colorOf} onOpenRun={onOpenRun} />
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------

function Summary({ rows, now }: { rows: CostRow[]; now: number }) {
  const cost = rows.reduce((s, r) => s + r.costUsd, 0);
  const tokens = rows.reduce((s, r) => s + r.totalTokens, 0);
  const split = rows.reduce(
    (acc, r) => {
      const sp = tokenSplit(r);
      acc.output += sp.output;
      acc.input += sp.input;
      acc.cacheRead += sp.cacheRead;
      return acc;
    },
    { output: 0, input: 0, cacheRead: 0 },
  );
  // Projection: only once the filtered runs span ≥ 6h (first filtered run → now); shorter windows extrapolate wildly.
  const windowMs = rows.length ? now - rows[0].t : 0;
  const canProject = windowMs >= MIN_PROJECTION_MS;
  const perDay = canProject ? (cost / windowMs) * 86_400_000 : 0;
  const splitTotal = split.output + split.input + split.cacheRead;
  const parts = [
    { key: "out", label: "Output", v: split.output, cls: "cost-tok-out" },
    { key: "in", label: "Input + cache write", v: split.input, cls: "cost-tok-in" },
    { key: "cr", label: "Cache read", v: split.cacheRead, cls: "cost-tok-cr" },
  ];

  return (
    <div className="cost-summary">
      <Tile label="Total Cost" value={fmtUsd(cost)} />
      <Tile label="Total Tokens" value={fmtTokens(tokens)}>
        {splitTotal > 0 && (
          <>
            <div className="cost-splitbar" role="img" aria-label={parts.map((p) => `${p.label} ${fmtTokens(p.v)}`).join(", ")}>
              {parts
                .filter((p) => p.v > 0)
                .map((p) => (
                  <span key={p.key} className={p.cls} style={{ flexGrow: p.v }} />
                ))}
            </div>
            <div className="cost-splitlegend">
              {parts.map((p) => (
                <span key={p.key}>
                  <i className={p.cls} aria-hidden />
                  {p.label} <b className="cost-num">{fmtTokens(p.v)}</b>
                </span>
              ))}
            </div>
          </>
        )}
      </Tile>
      <Tile label="Runs" value={rows.length.toLocaleString()} />
      <Tile label="Avg Per Run" value={rows.length ? fmtUsd(cost / rows.length) : "—"}>
        {rows.length > 0 && <div className="cost-tile-note">{fmtTokens(tokens / rows.length)} tokens</div>}
      </Tile>
      <Tile label="Projected Per Day" value={canProject ? `≈ ${fmtUsd(perDay)}` : "—"}>
        <div className="cost-tile-note">
          {canProject ? `Estimate: last ${fmtSpan(windowMs)} scaled to 24h` : "Needs ≥ 6h of history"}
        </div>
      </Tile>
    </div>
  );
}

function Tile({ label, value, children }: { label: string; value: string; children?: ReactNode }) {
  return (
    <div className="cost-tile">
      <div className="cost-tile-label">{label}</div>
      <div className="cost-tile-value">{value}</div>
      {children}
    </div>
  );
}

function Legend({ series, hidden, onToggle, onShowAll }: {
  series: SeriesDef[];
  hidden: Set<string>;
  onToggle: (key: string, isolate: boolean) => void;
  onShowAll: () => void;
}) {
  // A single series needs no legend — the chart titles name it.
  if (series.length < 2) return null;
  const click = (e: MouseEvent, key: string) => onToggle(key, e.altKey || e.metaKey || e.shiftKey);
  return (
    <div className="cost-legend" role="group" aria-label="Series">
      {series.map((s) => (
        <button
          key={s.key}
          type="button"
          className={`cost-legend-item${hidden.has(s.key) ? " is-off" : ""}`}
          aria-pressed={!hidden.has(s.key)}
          title="Click to show or hide. Shift-click or double-click to show only this series."
          onClick={(e) => click(e, s.key)}
          onDoubleClick={() => onToggle(s.key, true)}
        >
          <SeriesKey s={s} variant={s.key === TOTAL_KEY ? "line" : "point"} />
          <span className={s.isTotal || s.isOther ? undefined : "cost-agent"}>{s.label}</span>
        </button>
      ))}
      {hidden.size > 0 && (
        <button type="button" className="cost-link" onClick={onShowAll}>
          Show All
        </button>
      )}
    </div>
  );
}

function SpendByAgent({ rows, metric, colorOf, selected, onToggle }: {
  rows: CostRow[];
  metric: Metric;
  colorOf: (agentName: string) => string;
  selected: string[];
  onToggle: (agentName: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const agg = new Map<string, { v: number; runs: number }>();
  for (const r of rows) {
    const a = agg.get(r.agentName) ?? { v: 0, runs: 0 };
    a.v += metricValue(r, metric);
    a.runs += 1;
    agg.set(r.agentName, a);
  }
  const list = [...agg.entries()].sort((a, b) => b[1].v - a[1].v);
  const total = list.reduce((s, [, a]) => s + a.v, 0);
  const max = list[0]?.[1].v ?? 0;
  const shown = expanded ? list : list.slice(0, 8);

  return (
    <div className="cost-card">
      <div className="cost-card-title">{metric === "usd" ? "Spend" : "Tokens"} By Agent</div>
      <div className="cost-card-sub">Click an agent to filter to it</div>
      <ul className="cost-bars">
        {shown.map(([name, a]) => (
          <li key={name}>
            <button
              type="button"
              className={`cost-bar-row${selected.includes(name) ? " is-selected" : ""}`}
              onClick={() => onToggle(name)}
              aria-pressed={selected.includes(name)}
            >
              <span className="cost-bar-name cost-agent">{name}</span>
              <span className="cost-bar-track">
                <span
                  className="cost-bar"
                  style={{ width: `${max > 0 ? Math.max(0.5, (a.v / max) * 100) : 0}%`, background: colorOf(name) }}
                />
              </span>
              <span className="cost-bar-val cost-num">
                {fmtMetric(a.v, metric)}
                <span className="cost-bar-share">{total > 0 ? `${Math.round((a.v / total) * 100)}%` : ""}</span>
              </span>
              <span className="cost-bar-runs cost-num">
                {a.runs} {a.runs === 1 ? "run" : "runs"} · {fmtMetric(a.v / a.runs, metric)} avg
              </span>
            </button>
          </li>
        ))}
      </ul>
      {list.length > 8 && (
        <button type="button" className="cost-link" onClick={() => setExpanded((e) => !e)}>
          {expanded ? "Show Fewer" : `Show All ${list.length} Agents`}
        </button>
      )}
    </div>
  );
}
