import { useEffect, useMemo, useState } from "react";
import { fetchUsage, fmtCostOf, fmtDuration, fmtTokens, fmtUsd, shortModel, type UsageBucket, type UsageReport } from "../runTypes";

const PERIODS = [
  { id: "1", label: "24h", days: 1 },
  { id: "7", label: "7d", days: 7 },
  { id: "30", label: "30d", days: 30 },
  { id: "all", label: "All", days: undefined },
] as const;
type PeriodId = (typeof PERIODS)[number]["id"];

type SortKey = "key" | "runs" | "totalTokens" | "outputTokens" | "cacheReadTokens" | "costUsd" | "avgCostUsd" | "avgDurationMs";

const COLS: { key: SortKey; label: string; num: boolean }[] = [
  { key: "key", label: "", num: false },
  { key: "runs", label: "Runs", num: true },
  { key: "totalTokens", label: "Total Tokens", num: true },
  { key: "outputTokens", label: "Output", num: true },
  { key: "cacheReadTokens", label: "Cache Read", num: true },
  { key: "costUsd", label: "Cost", num: true },
  { key: "avgCostUsd", label: "Avg / Run", num: true },
  { key: "avgDurationMs", label: "Avg Duration", num: true },
];

function cell(b: UsageBucket, k: SortKey): string {
  switch (k) {
    case "runs":
      return b.measured < b.runs ? `${b.runs} (${b.measured} measured)` : String(b.runs);
    case "totalTokens":
    case "outputTokens":
    case "cacheReadTokens":
      return fmtTokens(b[k]);
    case "costUsd":
    case "avgCostUsd":
      return fmtCostOf({ costUsd: b[k], totalTokens: b.totalTokens });
    case "avgDurationMs":
      return b.avgDurationMs ? fmtDuration(b.avgDurationMs) : "—";
    default:
      return b.key;
  }
}

/** Sortable usage table with a share-of-cost bar; the Top Spender is highlighted. */
function UsageTable({ title, rows, total, renderKey }: { title: string; rows: UsageBucket[]; total: number; renderKey: (k: string) => React.ReactNode }) {
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "costUsd", desc: true });
  const sorted = useMemo(() => {
    const r = [...rows].sort((a, b) => {
      const d = sort.key === "key" ? a.key.localeCompare(b.key) : (a[sort.key] as number) - (b[sort.key] as number);
      return sort.desc ? -d : d;
    });
    return r;
  }, [rows, sort]);
  const top = rows.reduce<UsageBucket | null>((m, b) => (!m || b.costUsd > m.costUsd ? b : m), null);

  return (
    <div className="usage-table">
      <h4 className="plan-subhead">{title}</h4>
      {rows.length === 0 ? (
        <p className="empty">No runs in this period.</p>
      ) : (
        <div className="table-wrap">
          <table className="rtable">
            <thead>
              <tr>
                {COLS.map((c) => (
                  <th key={c.key} className={c.num ? "num" : undefined}>
                    <button
                      className="th-sort"
                      onClick={() => setSort((s) => ({ key: c.key, desc: s.key === c.key ? !s.desc : c.key !== "key" }))}
                      aria-sort={sort.key === c.key ? (sort.desc ? "descending" : "ascending") : undefined}
                    >
                      {c.label || title.replace(/^By /, "")}
                      {sort.key === c.key ? (sort.desc ? " ↓" : " ↑") : ""}
                    </button>
                  </th>
                ))}
                <th>Share of Cost</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((b) => {
                const share = total > 0 ? b.costUsd / total : 0;
                const isTop = top && b.key === top.key && b.costUsd > 0;
                return (
                  <tr key={b.key} className={isTop ? "usage-top" : undefined}>
                    {COLS.map((c) => (
                      <td key={c.key} className={c.num ? "num" : "rtable-title"}>
                        {c.key === "key" ? (
                          <>
                            {renderKey(b.key)}
                            {isTop && <span className="badge badge-warn badge-nocap usage-top-badge">Top Spender</span>}
                          </>
                        ) : (
                          cell(b, c.key)
                        )}
                      </td>
                    ))}
                    <td className="share-cell">
                      <span className="share-track" title={`${(share * 100).toFixed(1)}% of cost`}>
                        <span className="share-fill" style={{ width: `${Math.max(share * 100, share > 0 ? 1 : 0)}%` }} />
                      </span>
                      <span className="share-num">{(share * 100).toFixed(0)}%</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Cost per Day: one hue, single baseline, rounded data-ends, hover tooltip, labelled y-axis. */
function CostByDay({ days }: { days: UsageBucket[] }) {
  const [hover, setHover] = useState<number | null>(null);
  if (days.length === 0) return <p className="empty">No daily data.</p>;
  const W = 640;
  const H = 170;
  const padL = 44;
  const padB = 22;
  const padT = 10;
  const max = Math.max(...days.map((d) => d.costUsd), 0.01);
  // Clean tick ceiling.
  const mag = Math.pow(10, Math.floor(Math.log10(max)));
  const ceil = Math.ceil(max / mag) * mag;
  const ticks = [0, ceil / 2, ceil];
  const plotW = W - padL - 8;
  const plotH = H - padB - padT;
  const band = plotW / days.length;
  const barW = Math.min(24, Math.max(3, band - 2));
  const y = (v: number) => padT + plotH - (v / ceil) * plotH;
  const labelEvery = Math.ceil(days.length / 8);

  return (
    <div className="usage-chart">
      <h4 className="plan-subhead">Cost per Day</h4>
      <div className="chart-wrap">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Cost in US dollars per day" className="chart-svg">
          {ticks.map((t) => (
            <g key={t}>
              <line x1={padL} x2={W - 8} y1={y(t)} y2={y(t)} className="chart-grid" />
              <text x={padL - 6} y={y(t)} className="chart-axis" textAnchor="end" dominantBaseline="middle">
                {fmtUsd(t)}
              </text>
            </g>
          ))}
          {days.map((d, i) => {
            const x = padL + i * band + (band - barW) / 2;
            const h = Math.max(0, y(0) - y(d.costUsd));
            const r = Math.min(4, barW / 2, h);
            const top = y(0) - h;
            // Rounded data-end, square at the baseline.
            const path =
              h <= 0
                ? ""
                : `M${x},${y(0)} V${top + r} Q${x},${top} ${x + r},${top} H${x + barW - r} Q${x + barW},${top} ${x + barW},${top + r} V${y(0)} Z`;
            return (
              <g key={d.key} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
                {/* hit target bigger than the mark */}
                <rect x={padL + i * band} y={padT} width={band} height={plotH} fill="transparent" />
                {path && <path d={path} className={`chart-bar${hover === i ? " is-hover" : ""}`} />}
                {i % labelEvery === 0 && (
                  <text x={x + barW / 2} y={H - 6} className="chart-axis" textAnchor="middle">
                    {d.key.slice(5)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {hover !== null && days[hover] && (
          <div className="chart-tip" style={{ left: `${((padL + hover * band + band / 2) / W) * 100}%` }}>
            <strong>{days[hover].key}</strong>
            <span>{fmtUsd(days[hover].costUsd)}</span>
            <span className="faint">
              {days[hover].runs} runs · {fmtTokens(days[hover].totalTokens)} tokens
            </span>
          </div>
        )}
      </div>
      <details className="chart-table">
        <summary className="faint">Show as Table</summary>
        <table className="rtable">
          <thead>
            <tr>
              <th>Day</th>
              <th className="num">Runs</th>
              <th className="num">Tokens</th>
              <th className="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            {days.map((d) => (
              <tr key={d.key}>
                <td>{d.key}</td>
                <td className="num">{d.runs}</td>
                <td className="num">{fmtTokens(d.totalTokens)}</td>
                <td className="num">{fmtUsd(d.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

const PERIOD_KEY = "swarm.usagePeriod.v1";

/** Token / cost spend by agent, model and day. */
export function UsageView() {
  const [period, setPeriod] = useState<PeriodId>(() => {
    try {
      const v = localStorage.getItem(PERIOD_KEY);
      if (v && PERIODS.some((p) => p.id === v)) return v as PeriodId;
    } catch {
      /* ignore */
    }
    return "7";
  });
  const [report, setReport] = useState<UsageReport | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "missing" | "error">("loading");
  const [err, setErr] = useState("");

  useEffect(() => {
    try {
      localStorage.setItem(PERIOD_KEY, period);
    } catch {
      /* ignore */
    }
    let alive = true;
    const days = PERIODS.find((p) => p.id === period)?.days;
    const load = () =>
      fetchUsage(days)
        .then((r) => {
          if (!alive) return;
          if (r) {
            setReport(r);
            setState("ok");
          } else setState("missing");
        })
        .catch((e) => {
          if (!alive) return;
          setErr((e as Error).message);
          setState("error");
        });
    setState((s) => (s === "ok" ? s : "loading"));
    load();
    const t = setInterval(load, 30000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [period]);

  const t = report?.total;
  return (
    <div className="usage">
      <div className="pool-toolbar">
        <div className="seg">
          {PERIODS.map((p) => (
            <button key={p.id} className={`seg-btn${period === p.id ? " is-on" : ""}`} onClick={() => setPeriod(p.id)}>
              {p.label}
            </button>
          ))}
        </div>
        {report?.since && <span className="faint">since {new Date(report.since).toLocaleString()}</span>}
        {t && t.measured < t.runs && (
          <span className="faint" title="Stopped/failed runs that never reported usage aren't counted in tokens or cost">
            {t.runs - t.measured} run{t.runs - t.measured === 1 ? "" : "s"} without usage data
          </span>
        )}
      </div>

      {state === "missing" ? (
        <p className="empty">This server doesn't expose /api/runs/usage yet.</p>
      ) : state === "error" ? (
        <div className="banner banner-error">Usage: {err}</div>
      ) : !t ? (
        <p className="empty">Loading…</p>
      ) : (
        <>
          <div className="stat-tiles">
            <div className="stat-tile">
              <span className="stat-value">{fmtUsd(t.costUsd)}</span>
              <span className="stat-label">Total Cost</span>
            </div>
            <div className="stat-tile">
              <span className="stat-value">{fmtTokens(t.totalTokens)}</span>
              <span className="stat-label">Total Tokens ({fmtTokens(t.cacheReadTokens)} Cache Read)</span>
            </div>
            <div className="stat-tile">
              <span className="stat-value">{t.runs}</span>
              <span className="stat-label">Runs</span>
            </div>
            <div className="stat-tile">
              <span className="stat-value">{fmtUsd(t.avgCostUsd)}</span>
              <span className="stat-label">Avg Cost per Run</span>
            </div>
          </div>

          <UsageTable title="By Agent" rows={report!.byAgent} total={t.costUsd} renderKey={(k) => <code className="usage-agent">{k}</code>} />
          <UsageTable
            title="By Model"
            rows={report!.byModel}
            total={t.costUsd}
            renderKey={(k) => (
              <span className="chip chip-effort" title={k}>
                {shortModel(k)}
              </span>
            )}
          />
          <CostByDay days={report!.byDay} />
        </>
      )}
      <p className="faint usage-foot">
        Costs are list-price estimates reported by Claude Code; cache reads are billed at a discount and dominate token
        counts.
      </p>
    </div>
  );
}
