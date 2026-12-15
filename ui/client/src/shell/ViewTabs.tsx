import { Link } from "./Link";
import type { NavView } from "./navModel";

/** The views inside a navigation item (Work: Board, Repos …), as links. */
export function ViewTabs({ label, views, current, counts }: { label: string; views: NavView[]; current: string | null; counts?: Record<string, number> }) {
  if (views.length < 2) return null;
  return (
    <nav className="view-tabs" aria-label={`${label} views`}>
      {views.map((v) => {
        const n = counts?.[v.id] ?? 0;
        return (
          <Link key={v.id} to={v.to} className={`view-tab${v.id === current ? " is-on" : ""}`} aria-current={v.id === current ? "page" : undefined} title={v.hint || undefined}>
            {v.label}
            {n > 0 && <span className="tab-count">{n}</span>}
          </Link>
        );
      })}
    </nav>
  );
}
