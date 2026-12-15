import { useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChartTooltip, SeriesKey } from "./chartBits";
import { fmtAxis, fmtDateTime, fmtMetric, targetLabel } from "./format";
import { cumulative, fmtTimeTick, linear, nearestIndex, niceTicks, timeTicks } from "./model";
import type { CostRow, Metric, SeriesDef } from "./types";
import { useWidth } from "./useSize";

const H = 240;
const M = { top: 14, right: 14, bottom: 26, left: 52 };

/** Cumulative cost/tokens over the window: one step line per series, crosshair + tooltip listing every visible series. */
export function CumulativeChart({ rows, series, slots, metric, t0, t1, hidden }: {
  rows: CostRow[];
  series: SeriesDef[];
  slots: Map<string, number>;
  metric: Metric;
  t0: number;
  t1: number;
  hidden: Set<string>;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);

  const data = useMemo(() => cumulative(rows, series, slots, metric, t0), [rows, series, slots, metric, t0]);
  const visible = series.filter((s) => !hidden.has(s.key));
  const last = data.times.length - 1;
  const yMaxRaw = Math.max(0, ...visible.map((s) => data.values[s.key][last] ?? 0));
  const yt = niceTicks(yMaxRaw, 4);

  const pw = Math.max(40, width - M.left - M.right);
  const ph = H - M.top - M.bottom;
  const x = linear(t0, t1, M.left, M.left + pw);
  const y = linear(0, yt.max, M.top + ph, M.top);
  const tt = timeTicks(t0, t1, pw);
  const xEnd = x(t1);

  const path = (key: string) => {
    const vals = data.values[key];
    let d = `M${x(data.times[0]).toFixed(1)},${y(vals[0]).toFixed(1)}`;
    for (let i = 1; i < vals.length; i++) {
      d += `H${x(data.times[i]).toFixed(1)}V${y(vals[i]).toFixed(1)}`;
    }
    return `${d}H${xEnd.toFixed(1)}`;
  };

  // Paint order: Other under the agents, Total on top.
  const paint = [...visible].sort((a, b) => rank(a) - rank(b));
  const labelSeries = visible.find((s) => s.isTotal) ?? (visible.length === 1 ? visible[0] : undefined);

  const onMove = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const t = t0 + ((e.clientX - box.left - M.left) / pw) * (t1 - t0);
    setHover(nearestIndex(data.times, t));
  };
  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const d = e.key === "ArrowRight" ? 1 : -1;
      setHover((h) => Math.min(last, Math.max(0, (h ?? (d > 0 ? -1 : last + 1)) + d)));
    } else if (e.key === "Escape") setHover(null);
  };

  const hx = hover !== null ? x(data.times[hover]) : 0;
  const hoverRun = hover !== null ? data.runs[hover] : undefined;
  const tipRows =
    hover !== null
      ? [...visible]
          .map((s) => ({ s, v: data.values[s.key][hover] }))
          .sort((a, b) => Number(!!b.s.isTotal) - Number(!!a.s.isTotal) || b.v - a.v)
      : [];

  return (
    <div className="cost-chart" ref={ref}>
      <svg
        width={width}
        height={H}
        role="img"
        tabIndex={0}
        aria-label={`Cumulative ${metric === "usd" ? "cost" : "tokens"} over time. Use left and right arrow keys to step through runs.`}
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
        {paint.map((s) => (
          <path
            key={s.key}
            d={path(s.key)}
            fill="none"
            stroke={s.color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}
        {labelSeries && (
          <text className="cost-endlabel" x={xEnd} y={y(data.values[labelSeries.key][last])} dy={-8} textAnchor="end">
            {fmtMetric(data.values[labelSeries.key][last], metric)}
          </text>
        )}
        {hover !== null && (
          <g pointerEvents="none">
            <line className="cost-crosshair" x1={hx} x2={hx} y1={M.top} y2={M.top + ph} />
            {paint.map((s) => (
              <circle
                key={s.key}
                cx={hx}
                cy={y(data.values[s.key][hover])}
                r={4}
                fill={s.color}
                stroke="var(--cost-surface)"
                strokeWidth={2}
              />
            ))}
          </g>
        )}
        <rect
          x={M.left}
          y={M.top}
          width={pw}
          height={ph}
          fill="transparent"
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        />
      </svg>
      {hover !== null && (
        <ChartTooltip x={hx} y={M.top} width={width}>
          <div className="cost-tt-head">{fmtDateTime(data.times[hover])}</div>
          {hoverRun && (
            <div className="cost-tt-sub">
              after <span className="cost-agent">{hoverRun.agentName}</span> {hoverRun.label}
              {targetLabel(hoverRun) ? ` · ${targetLabel(hoverRun)}` : ""}
            </div>
          )}
          {tipRows.map(({ s, v }) => (
            <div className="cost-tt-row" key={s.key}>
              <SeriesKey s={s} variant="line" />
              <strong className="cost-num">{fmtMetric(v, metric)}</strong>
              <span className={s.isTotal || s.isOther ? "cost-tt-name" : "cost-tt-name cost-agent"}>{s.label}</span>
            </div>
          ))}
        </ChartTooltip>
      )}
    </div>
  );
}

function rank(s: SeriesDef): number {
  return s.isOther ? 0 : s.isTotal ? 2 : 1;
}
