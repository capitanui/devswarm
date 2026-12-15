import { useEffect, useRef, useState } from "react";

export interface MsOption {
  value: string;
  label: string;
  count: number;
}

/** Compact multi-select dropdown with per-option counts. Empty selection = all. */
export function MultiSelect({
  label,
  options,
  selected,
  onChange,
}: {
  label: string;
  options: MsOption[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const k = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", h);
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("mousedown", h);
      document.removeEventListener("keydown", k);
    };
  }, [open]);

  const summary =
    selected.length === 0
      ? "All"
      : selected.length === 1
        ? options.find((o) => o.value === selected[0])?.label ?? selected[0]
        : `${selected.length} selected`;
  const toggle = (v: string) => onChange(selected.includes(v) ? selected.filter((x) => x !== v) : [...selected, v]);

  return (
    <div className="ms" ref={ref}>
      <button className={`select ms-btn${selected.length ? " is-active" : ""}`} onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {label}: <strong>{summary}</strong> ▾
      </button>
      {open && (
        <div className="ms-pop" role="listbox" aria-multiselectable>
          {selected.length > 0 && (
            <button className="link-btn ms-clear" onClick={() => onChange([])}>
              Clear
            </button>
          )}
          {options.map((o) => (
            <label key={o.value} className="ms-opt">
              <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} />
              <span className="ms-label">{o.label}</span>
              <span className="ms-count">{o.count}</span>
            </label>
          ))}
          {options.length === 0 && <p className="faint">No options.</p>}
        </div>
      )}
    </div>
  );
}
