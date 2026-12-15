import { useMemo, useState } from "react";
import { fmtAgo, fmtDateTime, fmtDuration, fmtTokens, fmtUsd, kindLabel, runDurationMs, shortModel, targetLabel, tokenSplit } from "./format";
import type { CostRow } from "./types";

type SortKey = "started" | "agent" | "action" | "target" | "model" | "tokens" | "cost" | "duration";

const COLS: { key: SortKey; label: string; num?: boolean }[] = [
  { key: "started", label: "Started" },
  { key: "agent", label: "Agent" },
  { key: "action", label: "Action" },
  { key: "target", label: "Target" },
  { key: "model", label: "Model" },
  { key: "tokens", label: "Tokens", num: true },
  { key: "cost", label: "Cost", num: true },
  { key: "duration", label: "Duration", num: true },
];

const PAGE = 100;

function sortVal(r: CostRow, k: SortKey): number | string {
  switch (k) {
    case "started":
      return r.t;
    case "agent":
      return r.agentName.toLowerCase();
    case "action":
      return r.label.toLowerCase();
    case "target":
      return targetLabel(r).toLowerCase();
    case "model":
      return r.models.map(shortModel).join(",");
    case "tokens":
      return r.totalTokens;
    case "cost":
      return r.costUsd;
    case "duration":
      return runDurationMs(r) ?? -1;
  }
}

/** Sortable run table (cost desc by default) — also the chart's accessible table view. */
export function RunTable({ rows, colorOf, onOpenRun }: {
  rows: CostRow[];
  colorOf: (agentName: string) => string;
  onOpenRun?: (id: string) => void;
}) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "cost", dir: -1 });
  const [limit, setLimit] = useState(PAGE);
  const total = useMemo(() => rows.reduce((s, r) => s + r.costUsd, 0), [rows]);
  const sorted = useMemo(() => {
    const out = [...rows];
    out.sort((a, b) => {
      const va = sortVal(a, sort.key);
      const vb = sortVal(b, sort.key);
      const c = typeof va === "number" && typeof vb === "number" ? va - vb : String(va).localeCompare(String(vb));
      return c * sort.dir || b.t - a.t;
    });
    return out;
  }, [rows, sort]);
  const now = Date.now();

  const onSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: COLS.find((c) => c.key === key)?.num || key === "started" ? -1 : 1 }));

  return (
    <div className="cost-table-wrap">
      <table className="cost-table">
        <thead>
          <tr>
            {COLS.map((c) => (
              <th
                key={c.key}
                className={c.num ? "num" : undefined}
                aria-sort={sort.key === c.key ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
              >
                <button type="button" onClick={() => onSort(c.key)}>
                  {c.label}
                  <span className="cost-sort" aria-hidden>
                    {sort.key === c.key ? (sort.dir === 1 ? "▲" : "▼") : ""}
                  </span>
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.slice(0, limit).map((r) => {
            const sp = tokenSplit(r);
            const share = total > 0 ? r.costUsd / total : 0;
            return (
              <tr
                key={r.id}
                tabIndex={onOpenRun ? 0 : undefined}
                className={onOpenRun ? "is-clickable" : undefined}
                onClick={() => onOpenRun?.(r.id)}
                onKeyDown={(e) => {
                  if (onOpenRun && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    onOpenRun(r.id);
                  }
                }}
              >
                <td title={fmtDateTime(r.t)} className="cost-nowrap">
                  {fmtAgo(r.t, now)}
                </td>
                <td className="cost-nowrap">
                  <span className="cost-dot" style={{ background: colorOf(r.agentName) }} aria-hidden />
                  <span className="cost-agent">{r.agentName}</span>
                </td>
                <td>
                  {r.label || kindLabel(r.kind)}
                  {r.status !== "done" && <span className="cost-chip">{r.status[0].toUpperCase() + r.status.slice(1)}</span>}
                </td>
                <td>{targetLabel(r) && <span className="cost-target">{targetLabel(r)}</span>}</td>
                <td className="cost-nowrap cost-mono" title={r.models.join("\n")}>
                  {r.models.map(shortModel).join(", ") || "—"}
                </td>
                <td
                  className="num"
                  title={`Output ${sp.output.toLocaleString()}\nInput + cache write ${sp.input.toLocaleString()}\nCache read ${sp.cacheRead.toLocaleString()}`}
                >
                  {fmtTokens(r.totalTokens)}
                </td>
                <td className="num cost-costcell" title={`${(share * 100).toFixed(1)}% of filtered spend`}>
                  <span className="cost-share" aria-hidden>
                    <span style={{ width: `${Math.max(share > 0 ? 2 : 0, share * 100)}%` }} />
                  </span>
                  {fmtUsd(r.costUsd)}
                </td>
                <td className="num">{fmtDuration(runDurationMs(r))}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {sorted.length > limit && (
        <button type="button" className="cost-link cost-more" onClick={() => setLimit((l) => l + PAGE)}>
          Show {Math.min(PAGE, sorted.length - limit)} More of {sorted.length - limit}
        </button>
      )}
    </div>
  );
}
