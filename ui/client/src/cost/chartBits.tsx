/** Small SVG/HTML pieces shared by the Cost Explorer charts. */
import type { ReactNode } from "react";
import type { SeriesDef, Shape } from "./types";

/** A data marker. `ring` draws the 2px surface-colored ring that keeps overlapping marks legible. */
export function Marker({ shape, x, y, r = 4, color, ring = true, className }: {
  shape: Shape;
  x: number;
  y: number;
  r?: number;
  color: string;
  ring?: boolean;
  className?: string;
}) {
  const common = {
    fill: color,
    stroke: ring ? "var(--cost-surface)" : "none",
    strokeWidth: ring ? 2 : 0,
    paintOrder: "stroke" as const,
    className,
  };
  switch (shape) {
    case "square":
      return <rect x={x - r * 0.9} y={y - r * 0.9} width={r * 1.8} height={r * 1.8} rx={1} {...common} />;
    case "diamond": {
      const d = r * 1.25;
      return <path d={`M${x},${y - d}L${x + d},${y}L${x},${y + d}L${x - d},${y}Z`} {...common} />;
    }
    case "triangle": {
      const d = r * 1.2;
      return <path d={`M${x},${y - d}L${x + d},${y + d * 0.8}L${x - d},${y + d * 0.8}Z`} {...common} />;
    }
    case "line":
      return <rect x={x - r} y={y - 1} width={r * 2} height={2} rx={1} fill={color} className={className} />;
    default:
      return <circle cx={x} cy={y} r={r} {...common} />;
  }
}

/** Legend/tooltip key: a short stroke for lines, the marker shape for points. */
export function SeriesKey({ s, variant }: { s: SeriesDef; variant: "line" | "point" }) {
  return (
    <svg className="cost-key" width={16} height={12} aria-hidden>
      {variant === "line" || s.isTotal ? (
        <rect x={1} y={5} width={14} height={2} rx={1} fill={s.color} />
      ) : (
        <Marker shape={s.shape} x={8} y={6} r={4} color={s.color} ring={false} />
      )}
    </svg>
  );
}

/** Positioned tooltip that flips to stay inside its chart box. */
export function ChartTooltip({ x, y, width, children }: { x: number; y: number; width: number; children: ReactNode }) {
  const flip = x > width * 0.6;
  return (
    <div
      className="cost-tooltip"
      role="status"
      style={{
        left: flip ? undefined : Math.min(x + 14, Math.max(0, width - 220)),
        right: flip ? Math.max(0, width - x + 14) : undefined,
        top: Math.max(0, y),
      }}
    >
      {children}
    </div>
  );
}
