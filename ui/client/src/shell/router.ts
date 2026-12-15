/**
 * The path router. Every screen has an address, so a work item, a run, a
 * step inside a run and a settings section can be linked to, and the
 * browser's back and forward buttons move between them.
 *
 *   /work                     the board
 *   /work/repos               repositories
 *   /work/<tab>               a tab an optional module adds to Work
 *   /work/item/<key>          a work item (over the board)
 *   /runs                     live and recent runs
 *   /runs/<runId>?node=<id>   a run, with a step selected
 *   /runs/flows/<key>         a work item's hand-offs
 *   /runs/compare?a=<id>&b=<id>  two runs side by side
 *   /runs/ondemand            on-demand runs
 *   /inbox                    everything waiting for you
 *   /inbox/<id>               one item of it
 *   /insights                 usage; /insights/cost: the cost explorer
 *   /settings/<section>       a settings section
 *   /modules/<tab>            a tab of an optional module
 *
 * `?item=<key>` on any address opens that work item over the screen.
 *
 * A key, a run id or a step id is whatever the tracker or the harness made
 * it (`org/repo#12`, `A+B`, a key with a space): each is one percent-encoded
 * segment, so any text can be linked to.
 *
 * The addresses of before the router (`#agents/<runId>`, `#settings/<section>` …)
 * are redirected (legacyHashToPath), so old links and bookmarks keep working.
 *
 * This file is pure: parsing and building only. The browser side (history,
 * the current route as a hook) is in useRoute.ts.
 */

export type Section = "work" | "runs" | "inbox" | "insights" | "settings" | "modules";

export interface Route {
  section: Section;
  /**
   * The view inside the section — work: board, repos, or the id of a module tab shown there; runs: runs,
   * flows, ondemand; insights: usage, cost; settings: the section id ("" =
   * the first); modules: the tab id; inbox: inbox.
   */
  view: string;
  /** A work item opened over the screen. */
  item?: string;
  /** runs: the run that is open. */
  runId?: string;
  /** runs: the step selected in that run. */
  node?: string;
  /** runs/flows: the work item whose hand-offs are shown. */
  flow?: string;
  /** runs/compare: the two runs side by side (`b` absent = still to be chosen). */
  compare?: { a: string; b?: string };
  /** inbox: the item that is open. */
  inboxItem?: string;
}

export const HOME: Route = { section: "work", view: "board" };

const RUN_VIEWS = new Set(["flows", "ondemand"]);
const INSIGHT_VIEWS = new Set(["cost"]);
const SEGMENT_MAX = 256;

/**
 * What a decoded segment may be: any text a tracker or a harness uses as a
 * key or an id. Not empty or over-long, no control character, and not `.` or
 * `..`, which a browser resolves away before the router sees them.
 */
export function isSegment(v: string): boolean {
  return v.length > 0 && v.length <= SEGMENT_MAX && v !== "." && v !== ".." && !/[\u0000-\u001f\u007f]/.test(v);
}

function decode(s: string): string | null {
  try {
    const v = decodeURIComponent(s);
    return isSegment(v) ? v : null;
  } catch {
    return null;
  }
}

/** The route of an address, or null when it is not one of ours. */
export function parsePath(pathname: string, search = ""): Route | null {
  const raw = pathname.split("/").filter(Boolean);
  const parts: string[] = [];
  for (const p of raw) {
    const v = decode(p);
    if (v === null) return null;
    parts.push(v);
  }
  const query = new URLSearchParams(search);
  const item = query.get("item");
  const peek = item && isSegment(item) ? { item } : {};
  const [head, a, b, ...rest] = parts;
  if (head === undefined) return { ...HOME, ...peek };
  switch (head) {
    case "work": {
      if (a === undefined) return { ...HOME, ...peek };
      if (a === "item") return b !== undefined && rest.length === 0 ? { section: "work", view: "board", item: b } : null;
      // "repos", or the tab a module adds to Work (the navigation falls back to the board when no such tab is there).
      return b === undefined ? { section: "work", view: a, ...peek } : null;
    }
    case "runs": {
      if (a === undefined) return { section: "runs", view: "runs", ...peek };
      if (a === "flows") return rest.length === 0 ? { section: "runs", view: "flows", ...(b !== undefined ? { flow: b } : {}), ...peek } : null;
      if (a === "compare") {
        if (b !== undefined) return null;
        const ca = query.get("a");
        const cb = query.get("b");
        if (!ca || !isSegment(ca)) return { section: "runs", view: "runs", ...peek };
        return { section: "runs", view: "compare", compare: { a: ca, ...(cb && isSegment(cb) ? { b: cb } : {}) }, ...peek };
      }
      if (RUN_VIEWS.has(a)) return b === undefined ? { section: "runs", view: a, ...peek } : null;
      if (b !== undefined) return null;
      const node = query.get("node");
      return { section: "runs", view: "runs", runId: a, ...(node && isSegment(node) ? { node } : {}), ...peek };
    }
    case "inbox":
      return b === undefined ? { section: "inbox", view: "inbox", ...(a !== undefined ? { inboxItem: a } : {}), ...peek } : null;
    case "insights": {
      if (a === undefined) return { section: "insights", view: "usage", ...peek };
      return INSIGHT_VIEWS.has(a) && b === undefined ? { section: "insights", view: a, ...peek } : null;
    }
    case "settings":
      return b === undefined ? { section: "settings", view: a ?? "", ...peek } : null;
    case "modules":
      return a !== undefined && b === undefined ? { section: "modules", view: a, ...peek } : null;
    default:
      return null;
  }
}

const enc = encodeURIComponent;

/** The address of a route. `parsePath(buildPath(r))` is `r`. */
export function buildPath(r: Route): string {
  let path: string;
  let query = "";
  let peekInPath = false;
  switch (r.section) {
    case "work":
      if (r.view === "board" && r.item) {
        path = `/work/item/${enc(r.item)}`;
        peekInPath = true;
      } else path = r.view === "board" ? "/work" : `/work/${enc(r.view)}`;
      break;
    case "runs":
      if (r.view === "flows") path = `/runs/flows${r.flow ? `/${enc(r.flow)}` : ""}`;
      else if (r.view === "compare") {
        path = r.compare ? "/runs/compare" : "/runs";
        if (r.compare) query = `a=${enc(r.compare.a)}${r.compare.b ? `&b=${enc(r.compare.b)}` : ""}`;
      }
      else if (r.view !== "runs") path = `/runs/${enc(r.view)}`;
      else if (r.runId) {
        path = `/runs/${enc(r.runId)}`;
        if (r.node) query = `node=${enc(r.node)}`;
      } else path = "/runs";
      break;
    case "inbox":
      path = r.inboxItem ? `/inbox/${enc(r.inboxItem)}` : "/inbox";
      break;
    case "insights":
      path = r.view === "usage" ? "/insights" : `/insights/${enc(r.view)}`;
      break;
    case "settings":
      path = r.view ? `/settings/${enc(r.view)}` : "/settings";
      break;
    case "modules":
      path = `/modules/${enc(r.view)}`;
      break;
  }
  if (r.item && !peekInPath) query = `${query ? `${query}&` : ""}item=${enc(r.item)}`;
  return query ? `${path}?${query}` : path;
}

/** The address a link of before the router leads to now, or null when the hash is not one of those. */
export function legacyHashToPath(hash: string): string | null {
  const h = hash.replace(/^#/, "");
  if (!h || h.startsWith("/")) return null;
  const parts: string[] = [];
  for (const p of h.split("/")) {
    if (!p) continue;
    const v = decode(p);
    if (v === null) return null;
    parts.push(v);
  }
  const [tab, a, b] = parts;
  if (tab === undefined) return null;
  switch (tab) {
    case "board":
      return "/work";
    case "repos":
      return `/work/${tab}`;
    case "ondemand":
      return "/runs/ondemand";
    case "agents":
      if (a === undefined) return "/runs";
      if (a === "flow") return buildPath({ section: "runs", view: "flows", ...(b !== undefined ? { flow: b } : {}) });
      return buildPath({ section: "runs", view: "runs", runId: a });
    case "settings":
      return buildPath({ section: "settings", view: a ?? "" });
    default:
      // Every tab of an optional module was a top-level tab.
      return buildPath({ section: "modules", view: tab });
  }
}

/** Whether two routes are the same address. */
export function sameRoute(a: Route, b: Route): boolean {
  return buildPath(a) === buildPath(b);
}
