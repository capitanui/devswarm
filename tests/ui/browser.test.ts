/**
 * The browser side of the shell (UI redesign, build step 2), on a stand-in
 * for the browser: a window with a location, a history that can go back and
 * forward, events, a document element, localStorage and matchMedia.
 *
 *   1. the router's browser half (useRoute.ts): the address of before the
 *      router is replaced by its new one, `navigate` pushes an entry, back
 *      and forward move between entries and tell the listeners, an address
 *      that is not ours shows the home screen, keys with any characters
 *      open;
 *   2. the theme (theme.ts): the stored choice is applied before the first
 *      render, "system" follows the system setting as it changes, a choice
 *      is kept and survives a reload, another tab's change is taken over.
 *
 * Each scenario loads the module afresh (its state is per page load). This
 * is not a browser: it checks what the code asks of one, not what a real
 * one draws or does. Run: npm test.
 */
import assert from "node:assert/strict";

import type { Route } from "../../ui/client/src/shell/router.ts";

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

type Listener = (e: { type: string; key?: string }) => void;

/** As much of a browser as the shell uses. */
function fakeBrowser(address: string, opts: { stored?: Record<string, string>; systemDark?: boolean } = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const fire = (type: string, extra: Record<string, unknown> = {}) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn({ type, ...extra });
  };
  const split = (url: string) => {
    const u = new URL(url, "http://local.test");
    return { pathname: u.pathname, search: u.search, hash: u.hash };
  };
  const entries = [split(address)];
  let index = 0;
  const location = {
    get pathname() {
      return entries[index].pathname;
    },
    get search() {
      return entries[index].search;
    },
    get hash() {
      return entries[index].hash;
    },
    set hash(h: string) {
      // As in a browser: a new entry, then `hashchange`.
      entries.splice(index + 1, entries.length, { ...entries[index], hash: h });
      index++;
      fire("hashchange");
    },
  };
  const history = {
    get length() {
      return entries.length;
    },
    pushState(_s: unknown, _t: string, url: string) {
      entries.splice(index + 1, entries.length, split(url));
      index++;
    },
    replaceState(_s: unknown, _t: string, url: string) {
      entries[index] = split(url);
    },
    back() {
      if (index === 0) return;
      index--;
      fire("popstate");
    },
    forward() {
      if (index >= entries.length - 1) return;
      index++;
      fire("popstate");
    },
  };
  const store = new Map(Object.entries(opts.stored ?? {}));
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
  };
  let dark = !!opts.systemDark;
  const mqListeners = new Set<() => void>();
  const mq = {
    get matches() {
      return dark;
    },
    addEventListener: (_t: string, fn: () => void) => void mqListeners.add(fn),
  };
  const window = {
    location,
    history,
    localStorage,
    matchMedia: (_q: string) => mq,
    addEventListener: (t: string, fn: Listener) => void (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(fn),
    removeEventListener: (t: string, fn: Listener) => void listeners.get(t)?.delete(fn),
  };
  const document = { documentElement: { dataset: {} as Record<string, string> } };
  Object.assign(globalThis, { window, document, localStorage });
  return {
    address: () => `${location.pathname}${location.search}${location.hash}`,
    history,
    location,
    entries: () => entries.length,
    store,
    theme: () => document.documentElement.dataset.theme,
    setSystemDark(v: boolean) {
      dark = v;
      for (const fn of mqListeners) fn();
    },
    otherTab(key: string, value: string | null) {
      if (value === null) store.delete(key);
      else store.set(key, value);
      fire("storage", { key });
    },
  };
}

let load = 0;
/** A module as a page load gets it: with fresh state. */
const fresh = <T>(file: string): Promise<T> => import(`../../ui/client/src/shell/${file}?load=${++load}`) as Promise<T>;
type RouterModule = typeof import("../../ui/client/src/shell/useRoute.ts");
type ThemeModule = typeof import("../../ui/client/src/shell/theme.ts");

// ---------------------------------------------------------------------------
// 1. The router in the browser
// ---------------------------------------------------------------------------
{
  // An address of before the router.
  const b = fakeBrowser("/#agents/ab12cd34");
  const r = await fresh<RouterModule>("useRoute.ts");
  same([r.routeNow(), b.address(), b.entries()], [{ section: "runs", view: "runs", runId: "ab12cd34" }, "/runs/ab12cd34", 1], "an old hash address is replaced by its new address on load: same history entry, so back does not return to it");

  let told = 0;
  const off = r.onRouteChange(() => told++);

  // navigate pushes; the same address again does not.
  r.navigate("/work/pool");
  r.navigate("/work/pool");
  same([r.routeNow(), b.address(), b.entries(), told], [{ section: "work", view: "pool" }, "/work/pool", 2, 1], "navigate: a new history entry and one notification; going where you are is nothing");
  r.navigate({ section: "runs", view: "runs", runId: "ef56", node: "t3" });
  same([b.address(), b.entries(), r.routeNow().node], ["/runs/ef56?node=t3", 3, "t3"], "navigate takes a route: a run with a step selected has its own address");
  r.navigate({ section: "settings", view: "connectors" }, { replace: true });
  same([b.address(), b.entries(), told], ["/settings/connectors", 3, 3], "navigate with replace keeps the entry");

  // Back and forward.
  b.history.back();
  same([r.routeNow(), told], [{ section: "work", view: "pool" } as Route, 4], "back: the route of the entry before, and the listeners are told");
  b.history.back();
  same(r.routeNow(), { section: "runs", view: "runs", runId: "ab12cd34" }, "back again: the first entry — the redirected one, not the old hash");
  b.history.forward();
  b.history.forward();
  same([r.routeNow(), b.address(), told], [{ section: "settings", view: "connectors" } as Route, "/settings/connectors", 7], "forward: on again to the last entry");

  // Keys with any characters.
  for (const key of ["#12", "org/repo#12", "a+b", "My task 1", "ØK-7"]) {
    r.navigate({ section: "work", view: "board", item: key });
    same(r.routeNow(), { section: "work", view: "board", item: key }, `a work item with the key ${JSON.stringify(key)} opens: its address is read back to the same key`);
    r.navigate({ section: "runs", view: "flows", flow: key });
    same(r.routeNow().flow, key, `… and so do its hand-offs`);
  }
  r.navigate({ section: "work", view: "board", item: "org/repo#12" });
  same(b.address(), "/work/item/org%2Frepo%2312", "(the key is one encoded segment of the address)");
  r.navigate({ section: "runs", view: "runs", item: "org/repo#12" });
  same([b.address(), r.routeNow().item], ["/runs?item=org%2Frepo%2312", "org/repo#12"], "… or the `item` of another screen's address");

  off();
  const before = told;
  r.navigate("/inbox");
  same(told, before, "an unsubscribed listener is not told");
}
{
  // An old hash that arrives while the page is open (a link clicked in a document).
  const b = fakeBrowser("/");
  const r = await fresh<RouterModule>("useRoute.ts");
  same([r.routeNow(), b.address()], [{ section: "work", view: "board" }, "/"], "the root is the board");
  let told = 0;
  r.onRouteChange(() => told++);
  b.location.hash = "#settings/connectors";
  same([r.routeNow(), b.address(), told], [{ section: "settings", view: "connectors" } as Route, "/settings/connectors", 1], "an old hash address set later is redirected too");
}
{
  const b = fakeBrowser("/nope/at/all?x=1");
  const r = await fresh<RouterModule>("useRoute.ts");
  same([r.routeNow(), b.address(), b.entries()], [{ section: "work", view: "board" }, "/work", 1], "an address that is not one of ours shows the home screen, under the home address");
}
{
  // A hash under a real address is a link into the page, not an old address.
  const b = fakeBrowser("/runs/ab12#prs");
  const r = await fresh<RouterModule>("useRoute.ts");
  same([r.routeNow(), b.address()], [{ section: "runs", view: "runs", runId: "ab12" }, "/runs/ab12#prs"], "a hash under a path is left alone");
}
{
  // A deep link straight to a work item whose key needs encoding.
  fakeBrowser("/work/item/org%2Frepo%2312");
  const r = await fresh<RouterModule>("useRoute.ts");
  same(r.routeNow(), { section: "work", view: "board", item: "org/repo#12" }, "a deep link to such a work item opens it");
}

// ---------------------------------------------------------------------------
// 2. The theme in the browser
// ---------------------------------------------------------------------------
{
  const b = fakeBrowser("/", { systemDark: true });
  const t = await fresh<ThemeModule>("theme.ts");
  same(b.theme(), undefined, "(nothing is applied before initTheme)");
  t.initTheme();
  same(b.theme(), "dark", "no stored choice: the theme follows the system (dark)");
  b.setSystemDark(false);
  same(b.theme(), "light", "… and changes with it");

  let told = 0;
  t.onThemeChoice(() => told++);
  t.setThemeChoice("dark");
  same([b.theme(), b.store.get(t.THEME_KEY), told], ["dark", "dark", 1], "a choice is applied, stored, and announced");
  b.setSystemDark(true);
  b.setSystemDark(false);
  same(b.theme(), "dark", "… and the system setting no longer changes it");
  t.setThemeChoice("light");
  same([b.theme(), b.store.get(t.THEME_KEY)], ["light", "light"], "the other choice likewise");
  t.setThemeChoice("system");
  same([b.theme(), b.store.has(t.THEME_KEY)], ["light", false], "back to system: the stored choice is removed and the system is followed again");

  // Density: the other appearance choice, kept and applied the same way.
  const density = () => (globalThis as unknown as { document: { documentElement: { dataset: Record<string, string> } } }).document.documentElement.dataset.density;
  same(density(), undefined, "(no density is applied before initDensity)");
  t.initDensity();
  same(density(), "comfortable", "no stored density: comfortable");
  t.setDensity("compact");
  same([density(), b.store.get(t.DENSITY_KEY)], ["compact", "compact"], "a density is applied as data-density and stored");
  b.otherTab(t.DENSITY_KEY, null);
  same(density(), "comfortable", "… and follows a change made in another tab");
  same([t.isDensity("compact"), t.isDensity("cosy"), t.densityLabel("compact"), t.DENSITIES], [true, false, "Compact", ["comfortable", "compact"]], "the densities there are");
  b.setSystemDark(true);
  same(b.theme(), "dark", "(dark again when the system turns dark)");

  // Another tab chose.
  b.otherTab(t.THEME_KEY, "light");
  same([b.theme(), told], ["light", 4], "a choice made in another tab is taken over");
  b.otherTab("something.else", "x");
  same(told, 4, "… other keys are not ours");
}
{
  // The next page load.
  const b = fakeBrowser("/", { systemDark: true, stored: { "swarm.theme.v1": "light" } });
  const t = await fresh<ThemeModule>("theme.ts");
  t.initTheme();
  same(b.theme(), "light", "a stored choice is applied on load, whatever the system says");
  b.setSystemDark(false);
  b.setSystemDark(true);
  same(b.theme(), "light", "… and holds");
}
{
  const b = fakeBrowser("/", { systemDark: false, stored: { "swarm.theme.v1": "purple" } });
  const t = await fresh<ThemeModule>("theme.ts");
  t.initTheme();
  same(b.theme(), "light", "a stored value that is not a choice is read as system");
}
{
  // Storage that refuses (private mode): the choice still applies for this page.
  const b = fakeBrowser("/", { systemDark: false });
  (globalThis as any).localStorage = {
    getItem: () => {
      throw new Error("blocked");
    },
    setItem: () => {
      throw new Error("blocked");
    },
    removeItem: () => {
      throw new Error("blocked");
    },
  };
  const t = await fresh<ThemeModule>("theme.ts");
  t.initTheme();
  t.setThemeChoice("dark");
  same(b.theme(), "dark", "with storage blocked, the choice applies until the page is reloaded");
}

ok(load >= 9, "(each scenario loaded its module afresh)");
console.log(`ui browser: ok — ${checks} checks`);
