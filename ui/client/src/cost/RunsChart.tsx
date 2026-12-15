import { useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChartTooltip, Marker } from "./chartBits";
import { fmtAxis, fmtDateTime, fmtDuration, fmtMetric, fmtTokens, fmtUsd, kindLabel, runDurationMs, shortModel, targetLabel, tokenSplit } from "./format";
import { fmtTimeTick, linear, metricValue, niceTicks, seriesKeyOf, timeTicks } from "./model";
import type { CostRow, Metric, SeriesDef } from "./types";
import { useWidth } from "./useSize";

const H = 240;
const M = { top: 14, right: 14, bottom: 26, left: 52 };
/** Pointer must be within this many px of a mark (≥ 24px hit target). */
const HIT_RADIUS = 18;

/** Every run as one mark (x = start, y = cost or tokens), shape + color by agent; nearest-point hover, click opens the run. */
export function RunsChart({ rows, series, slots, metric, t0, t1, hidden, onOpenRun }: {
  rows: CostRow[];
  series: SeriesDef[];
  slots: Map<string, number>;
  metric: Metric;
  t0: number;
  t1: number;
  hidden: Set<string>;
  onOpenRun?: (id: string) => void;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const byKey = useMemo(() => new Map(series.map((s) => [s.key, s])), [series]);
  const pts = useMemo(
    () =>
      rows
        .map((r) => ({ r, s: byKey.get(seriesKeyOf(r.agentName, slots)) }))
        .filter((p): p is { r: CostRow; s: SeriesDef } => !!p.s && !hidden.has(p.s.key)),
    [rows, byKey, slots, hidden],
  );

  const yt = niceTicks(Math.max(0, ...pts.map((p) => metricValue(p.r, metric))), 4);
  const pw = Math.max(40, width - M.left - M.right);
  const ph = H - M.top - M.bottom;
  const x = linear(t0, t1, M.left, M.left + pw);
  const y = linear(0, yt.max, M.top + ph, M.top);
  const tt = timeTicks(t0, t1, pw);

  const placed = pts.map((p) => ({ ...p, px: x(p.r.t), py: y(metricValue(p.r, metric)) }));
  // Other first so colored agents sit on top.
  const order = placed.map((_, i) => i).sort((a, b) => Number(!placed[b].s.isOther) - Number(!placed[a].s.isOther));

  const onMove = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const mx = e.clientX - box.left;
    const my = e.clientY - box.top;
    let best = -1;
    let bestD = HIT_RADIUS * HIT_RADIUS;
    placed.forEach((p, i) => {
      const d = (p.px - mx) ** 2 + (p.py - my) ** 2;
      if (d <= bestD) {
        bestD = d;
        best = i;
      }
    });
    setHover(best >= 0 ? best : null);
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (!placed.length) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const d = e.key === "ArrowRight" ? 1 : -1;
      setHover((h) => Math.min(placed.length - 1, Math.max(0, (h ?? (d > 0 ? -1 : placed.length)) + d)));
    } else if (e.key === "Enter" && hover !== null) {
      onOpenRun?.(placed[hover].r.id);
    } else if (e.key === "Escape") setHover(null);
  };

  const hp = hover !== null ? placed[hover] : undefined;

  return (
    <div className="cost-chart" ref={ref}>
      <svg
        width={width}
        height={H}
        role="img"
        tabIndex={0}
        aria-label={`${metric === "usd" ? "Cost" : "Tokens"} per run over time. Arrow keys step through runs, Enter opens one.`}
        onKeyDown={onKey}
        onBlur={() => setHover(null)}
      >
        {yt.ticks.map((v) => (
          <g key={v}>
            <line className={v === 0 ? "cost-baseline" : "cost-grid"} x1={M.left} x2={M.left + pw} y1={y(v)} y2={y(v)} />
            <text className="cost-axis" x={M.left - 8} y={y(v)} dy="0.32em" textAnchor="end">
              {fmtAxis(v, metric, yt.step)}
            </text>
          </g>
        ))}
        {tt.ticks.map((t) => (
          <text key={t} className="cost-axis" x={x(t)} y={H - 8} textAnchor="middle">
            {fmtTimeTick(t, tt.span)}
          </text>
        ))}
        {order.map((i) => {
          const p = placed[i];
          return <Marker key={p.r.id} shape={p.s.shape} x={p.px} y={p.py} r={4} color={p.s.color} />;
        })}
        {hp && (
          <g pointerEvents="none">
            <Marker shape={hp.s.shape} x={hp.px} y={hp.py} r={6} color={hp.s.color} />
            <circle className="cost-focus-ring" cx={hp.px} cy={hp.py} r={10} />
          </g>
        )}
        <rect
          x={M.left - HIT_RADIUS / 2}
          y={0}
          width={pw + HIT_RADIUS}
          height={M.top + ph + 6}
          fill="transparent"
          style={{ cursor: hp && onOpenRun ? "pointer" : "default" }}
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
          onClick={() => hp && onOpenRun?.(hp.r.id)}
        />
      </svg>
      {hp && (
        <ChartTooltip x={hp.px} y={Math.max(0, hp.py - 40)} width={width}>
          <RunTip r={hp.r} metric={metric} />
        </ChartTooltip>
      )}
    </div>
  );
}

function RunTip({ r, metric }: { r: CostRow; metric: Metric }) {
  const sp = tokenSplit(r);
  const target = targetLabel(r);
  return (
    <>
      <div className="cost-tt-big">
        <strong className="cost-num">{fmtMetric(metricValue(r, metric), metric)}</strong>
        <span className="cost-tt-dim">{metric === "usd" ? `${fmtTokens(r.totalTokens)} tokens` : fmtUsd(r.costUsd)}</span>
      </div>
      <div className="cost-tt-head">
        <span className="cost-agent">{r.agentName}</span> {r.label}
      </div>
      <div className="cost-tt-sub">
        {[target, kindLabel(r.kind), r.models.map(shortModel).join(", ")].filter(Boolean).join(" · ")}
      </div>
      <div className="cost-tt-sub">
        Output {fmtTokens(sp.output)} · Input + cache write {fmtTokens(sp.input)} · Cache read {fmtTokens(sp.cacheRead)}
      </div>
      <div className="cost-tt-sub">
        {fmtDateTime(r.t)} · {fmtDuration(runDurationMs(r))}
        {r.turns ? ` · ${r.turns} turns` : ""}
        {r.status !== "done" ? ` · ${r.status[0].toUpperCase()}${r.status.slice(1)}` : ""}
      </div>
    </>
  );
}
