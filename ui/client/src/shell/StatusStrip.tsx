import { Link } from "./Link";
import { ThemeButton } from "./ThemeSwitch";
import { ShellIcons } from "./icons";
import type { ThemeChoice } from "./theme";

export interface SpendToday {
  /** Cost of the runs that started today and reported or allowed computing one. */
  costUsd: number;
  /** Runs counted. */
  runs: number;
  /** Runs today whose cost is not known: the figure is a lower bound. */
  unknown: number;
}

/**
 * Today's spend as text. A cost that is not known is never shown as zero:
 * with nothing known the strip says so, and a partial figure is marked "≥".
 */
export function spendText(s: SpendToday | null): { text: string; title: string } {
  if (!s) return { text: "Spend today: …", title: "Not loaded yet" };
  const usd = s.costUsd >= 100 ? `$${s.costUsd.toFixed(0)}` : `$${s.costUsd.toFixed(2)}`;
  if (s.runs === 0 && s.unknown === 0) return { text: "Spend today: $0.00", title: "No run has started today" };
  if (s.runs === 0) return { text: "Spend today: unknown", title: `${s.unknown} run${s.unknown === 1 ? "" : "s"} today, none with a known cost` };
  if (s.unknown > 0) return { text: `Spend today: ≥ ${usd}`, title: `${s.runs} run${s.runs === 1 ? "" : "s"} with a known cost; ${s.unknown} more whose cost is not known` };
  return { text: `Spend today: ${usd}`, title: `${s.runs} run${s.runs === 1 ? "" : "s"} started today` };
}

interface Props {
  title: string;
  hint: string;
  running: number;
  pending: number;
  spend: SpendToday | null;
  conn: { state: string; label: string };
  lastUpdated: number | null;
  theme: ThemeChoice;
  onTheme: (next: ThemeChoice) => void;
  onRefresh: () => void;
  onOpenPalette: () => void;
}

/**
 * The strip above every screen: where you are, and the three things that are
 * true everywhere — runs in progress, gates and questions waiting, today's
 * spend — each a link to the screen that explains it.
 */
export function StatusStrip({ title, hint, running, pending, spend, conn, lastUpdated, theme, onTheme, onRefresh, onOpenPalette }: Props) {
  const s = spendText(spend);
  return (
    <header className="page-head status-strip">
      <h1 className="page-title">{title}</h1>
      <span className="page-hint">{hint}</span>
      <div className="strip-status" role="status" aria-label="Status">
        <Link to="/runs" className={`strip-chip${running > 0 ? " is-running" : ""}`} title="Agent runs in progress">
          <span className="strip-dot" aria-hidden="true" />
          {running} running
        </Link>
        <Link to="/inbox" className={`strip-chip${pending > 0 ? " is-waiting" : ""}`} title="Gates and questions waiting for you">
          <span className="strip-dot" aria-hidden="true" />
          {pending} waiting
        </Link>
        <Link to="/insights" className="strip-chip" title={s.title}>
          {s.text}
        </Link>
      </div>
      <div className="strip-actions">
        <button type="button" className="strip-search" onClick={onOpenPalette} aria-haspopup="dialog" title="Jump to a run, a work item or a settings section">
          {ShellIcons.search}
          <span>Jump to…</span>
          <kbd>{"⌘"}K</kbd>
        </button>
        <span className={`conn conn-${conn.state}`} title={lastUpdated ? `Updated ${new Date(lastUpdated).toLocaleTimeString()}` : undefined}>
          <span className="conn-dot" aria-hidden="true" />
          <span>{conn.label}</span>
        </span>
        <button type="button" className="strip-btn" onClick={onRefresh} title="Refresh" aria-label="Refresh">
          {ShellIcons.refresh}
        </button>
        <ThemeButton choice={theme} onChange={onTheme} />
      </div>
    </header>
  );
}
