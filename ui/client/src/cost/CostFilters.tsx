import { useEffect, useRef, useState } from "react";
import type { FacetOption } from "./model";
import type { CostFilters, Metric, Period } from "./types";

const PERIODS: { value: Period; label: string }[] = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All" },
];

/** One filter row above everything it scopes. */
export function CostFiltersBar({ filters, onChange, agentOptions, modelOptions, kindOptions, onReset }: {
  filters: CostFilters;
  onChange: (next: CostFilters) => void;
  agentOptions: FacetOption[];
  modelOptions: FacetOption[];
  kindOptions: FacetOption[];
  onReset: () => void;
}) {
  const set = <K extends keyof CostFilters>(k: K, v: CostFilters[K]) => onChange({ ...filters, [k]: v });
  const dirty = filters.agents.length + filters.models.length + filters.kinds.length > 0 || filters.q.trim() !== "";
  return (
    <div className="cost-filters" role="toolbar" aria-label="Cost Filters">
      <Segmented label="Period" value={filters.period} options={PERIODS} onChange={(v) => set("period", v)} />
      <FacetSelect label="Agent" mono options={agentOptions} selected={filters.agents} onChange={(v) => set("agents", v)} />
      <FacetSelect label="Model" mono options={modelOptions} selected={filters.models} onChange={(v) => set("models", v)} />
      <FacetSelect label="Kind" options={kindOptions} selected={filters.kinds} onChange={(v) => set("kinds", v)} />
      <label className="cost-search">
        <span className="cost-sr">Target</span>
        <input
          type="search"
          placeholder="Target, e.g. an issue key"
          value={filters.q}
          onChange={(e) => set("q", e.target.value)}
        />
      </label>
      {dirty && (
        <button type="button" className="cost-link" onClick={onReset}>
          Clear Filters
        </button>
      )}
      <span className="cost-spacer" />
      <Segmented<Metric>
        label="Metric"
        value={filters.metric}
        options={[
          { value: "usd", label: "$" },
          { value: "tokens", label: "Tokens" },
        ]}
        onChange={(v) => set("metric", v)}
      />
    </div>
  );
}

function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
}) {
  return (
    <div className="cost-seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className={value === o.value ? "is-on" : ""}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Multi-select dropdown with counts. Empty selection = all. */
function FacetSelect({ label, options, selected, onChange, mono }: {
  label: string;
  options: FacetOption[];
  selected: string[];
  onChange: (next: string[]) => void;
  mono?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Keep selected values listed even if they have no runs in the current window.
  const opts: FacetOption[] = [
    ...options,
    ...selected.filter((v) => !options.some((o) => o.value === v)).map((v) => ({ value: v, label: v, count: 0 })),
  ];
  const summary =
    selected.length === 0
      ? "All"
      : selected.length === 1
        ? opts.find((o) => o.value === selected[0])?.label ?? selected[0]
        : `${selected.length} Selected`;
  const toggle = (v: string) => onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v]);

  return (
    <div className="cost-ms" ref={ref}>
      <button
        type="button"
        className={`cost-ms-btn${selected.length ? " is-active" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="cost-ms-label">{label}</span>
        <span className={mono && selected.length === 1 ? "cost-mono" : undefined}>{summary}</span>
        <span aria-hidden>▾</span>
      </button>
      {open && (
        <div className="cost-ms-pop" role="listbox" aria-multiselectable aria-label={label}>
          {opts.length === 0 && <div className="cost-ms-empty">No values in this period.</div>}
          {opts.map((o) => (
            <label key={o.value} className="cost-ms-opt" title={o.title}>
              <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} />
              <span className={mono ? "cost-mono" : undefined}>{o.label}</span>
              <span className="cost-ms-count">{o.count}</span>
            </label>
          ))}
          {selected.length > 0 && (
            <button type="button" className="cost-link cost-ms-clear" onClick={() => onChange([])}>
              Clear
            </button>
          )}
        </div>
      )}
    </div>
  );
}
