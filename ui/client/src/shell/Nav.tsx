import type { ReactNode } from "react";
import { Link } from "./Link";
import { ShellIcons, pathIcon } from "./icons";
import type { NavEntry, NavModel } from "./navModel";

export interface NavBadgeView {
  value: number;
  tone?: "attn" | "plain";
  title?: string;
}

/** What an entry shows next to its label: counts, and a status dot (always with a title — never colour alone). */
export interface NavDecor {
  badges?: NavBadgeView[];
  dot?: { kind: "running" | "ready"; title: string };
  /** Icon paths of a module tab. */
  icon?: string[];
}

interface Props {
  appName: string;
  model: NavModel;
  /** The id of the entry that is current (activeNav().entry). */
  current: string;
  decor: Record<string, NavDecor>;
  side: "left" | "right";
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onToggleSide: () => void;
  onNewTask: () => void;
}

const PRIMARY_ICON: Record<string, ReactNode> = {
  work: ShellIcons.work,
  runs: ShellIcons.runs,
  inbox: ShellIcons.inbox,
  insights: ShellIcons.insights,
  settings: ShellIcons.settings,
};

function Item({ entry, on, decor, collapsed }: { entry: NavEntry; on: boolean; decor?: NavDecor; collapsed: boolean }) {
  const badges = (decor?.badges ?? []).filter((b) => b.value > 0);
  const total = badges.reduce((n, b) => n + b.value, 0);
  const icon = PRIMARY_ICON[entry.id] ?? (decor?.icon?.length ? pathIcon(decor.icon) : ShellIcons.module);
  return (
    <li>
      <Link to={entry.to} className={`sb-item${on ? " is-on" : ""}`} aria-current={on ? "page" : undefined} title={collapsed ? `${entry.label}${total ? ` (${total})` : ""}` : entry.hint || undefined}>
        <span className="sb-ico">{icon}</span>
        <span className="sb-label">{entry.label}</span>
        {decor?.dot && (
          <span className={`sb-dot sb-dot-${decor.dot.kind}`} title={decor.dot.title} role="img" aria-label={decor.dot.title} />
        )}
        <span className="sb-badges">
          {badges.map((b, i) => (
            <span key={i} className={`sb-count${b.tone === "attn" ? " sb-count-attn" : ""}`} title={b.title}>
              {b.value}
              {b.title && <span className="sr-only"> {b.title}</span>}
            </span>
          ))}
        </span>
        {badges.some((b) => b.tone === "attn") && <span className="sb-pip" aria-hidden="true" />}
      </Link>
    </li>
  );
}

/**
 * The navigation rail: the five items, then the "Modules" group (the
 * pull-request lists and the tabs of optional modules). Every item is a link
 * with a real address.
 */
export function Nav({ appName, model, current, decor, side, collapsed, onToggleCollapsed, onToggleSide, onNewTask }: Props) {
  return (
    <aside className={`sidebar sidebar-${side}${collapsed ? " is-collapsed" : ""}`}>
      <div className="sb-head">
        <span className="brand-mark" aria-hidden="true" />
        <span className="sb-brand">{appName}</span>
        <button type="button" className="sb-icon-btn sb-collapse" onClick={onToggleCollapsed} title={collapsed ? "Expand the menu" : "Collapse the menu to icons"} aria-label={collapsed ? "Expand the menu" : "Collapse the menu"} aria-expanded={!collapsed}>
          {collapsed ? ShellIcons.expand(side) : ShellIcons.collapse(side)}
        </button>
      </div>

      <button type="button" className="sb-new" onClick={onNewTask} title="Add a task that is not on the tracker yet">
        {ShellIcons.plus}
        <span className="sb-label">New Task</span>
      </button>

      <nav className="sb-nav" aria-label="Main">
        <ul className="sb-group sb-list">
          {model.primary.map((e) => (
            <Item key={e.id} entry={e} on={e.id === current} decor={decor[e.id]} collapsed={collapsed} />
          ))}
        </ul>
        {model.modules.length > 0 && (
          <div className="sb-group">
            <div className="sb-group-title" id="sb-modules-title">
              Modules
            </div>
            <ul className="sb-list" aria-labelledby="sb-modules-title">
              {model.modules.map((e) => (
                <Item key={e.id} entry={e} on={e.id === current} decor={decor[e.id]} collapsed={collapsed} />
              ))}
            </ul>
          </div>
        )}
      </nav>

      <div className="sb-foot">
        <span className="sb-label sb-foot-hint">
          <kbd>{"⌘"}K</kbd> / <kbd>Ctrl K</kbd> to jump
        </span>
        <span className="sb-foot-actions">
          <button type="button" className="sb-icon-btn" onClick={onToggleSide} title={side === "right" ? "Move the menu to the left" : "Move the menu to the right"} aria-label="Switch menu side">
            {ShellIcons.swap}
          </button>
        </span>
      </div>
    </aside>
  );
}
