/**
 * The zoom buttons of a graph canvas (top right of the run graph and of the
 * workflow canvas): zoom out, the scale, zoom in, fit. `children` come
 * before them — a canvas's own buttons, in the same bar.
 */
import type { ReactNode } from "react";

const glyph = (d: string) => (
  <span className="ri">
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={d} />
    </svg>
  </span>
);

/** The glyphs of the bar, for a canvas that draws the same signs elsewhere (the + of an edge, the − of a box). */
export const CanvasGlyph = {
  plus: glyph("M8 3v10M3 8h10"),
  minus: glyph("M3 8h10"),
  fit: glyph("M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"),
};

export function CanvasTools({ scale, onZoom, onFit, label = "Zoom", children }: { scale: number; onZoom(factor: number): void; onFit(): void; label?: string; children?: ReactNode }) {
  return (
    <div className="gc-tools" role="toolbar" aria-label={label}>
      {children}
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => onZoom(0.8)} aria-label="Zoom out">
        {CanvasGlyph.minus}
      </button>
      <span className="gc-scale" aria-live="off">
        {Math.round(scale * 100)}%
      </span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => onZoom(1.25)} aria-label="Zoom in">
        {CanvasGlyph.plus}
      </button>
      <button type="button" className="btn btn-ghost btn-sm" onClick={onFit} aria-label="Fit the graph to the view">
        {CanvasGlyph.fit}
        Fit
      </button>
    </div>
  );
}
