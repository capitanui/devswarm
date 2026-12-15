/**
 * The navigation model: five items (Work, Runs, Inbox, Insights, Settings),
 * the views inside each, and a "Modules" group for the tabs optional modules
 * bring. Which screen a route shows is decided here too, so the shell, the
 * command palette and the tests agree.
 *
 * Nothing here names a module: the tabs come from the server
 * (GET /api/config → `moduleUi`). A tab says where it sits (`group`): a
 * `work` tab is a view of Work (`/work/<tab>`), an `insights` tab a view of
 * Insights, any other an entry of the Modules group (`/modules/<tab>`). With
 * every module off there is no Modules group and Work is the board and the
 * repositories.
 */
import { buildPath, type Route, type Section } from "./router";

/** A module tab as far as the navigation needs it (moduleApi.ts ModuleTabMeta). */
export interface NavTab {
  id: string;
  label: string;
  hint?: string;
  group: string;
  icon?: string[];
}

export type PrimaryId = "work" | "runs" | "inbox" | "insights" | "settings";

export interface NavView {
  /** Screen id (see `screenOf`). */
  id: string;
  label: string;
  hint: string;
  to: string;
}

export interface NavEntry {
  id: string;
  label: string;
  hint: string;
  to: string;
  /** The views inside it, when there is more than one. */
  views: NavView[];
}

export interface NavModel {
  primary: NavEntry[];
  /** The "Modules" group: the tabs of optional modules that are not a view of Work or Insights. */
  modules: NavEntry[];
}

/** What is on screen for a route. `core` screens are built in; `module` is a tab of an optional module. */
export type Screen = { kind: "core"; id: CoreScreen } | { kind: "module"; id: string };
export type CoreScreen = "board" | "repos" | "runs" | "ondemand" | "inbox" | "insights" | "settings";

const view = (id: string, label: string, hint: string, route: Route): NavView => ({ id, label, hint, to: buildPath(route) });

/** Module tabs shown as views of Insights or of Work; every other module tab is an entry of the Modules group. */
const inInsights = (t: NavTab): boolean => t.group === "insights";
const inWork = (t: NavTab): boolean => t.group === "work";
/** The address of a module tab: a view of Work is under /work, every other tab under /modules. */
const routeOfTab = (t: NavTab): Route => ({ section: inWork(t) ? "work" : "modules", view: t.id });

export function buildNav(tabs: NavTab[]): NavModel {
  const moduleView = (t: NavTab): NavView => view(t.id, t.label, t.hint ?? "", routeOfTab(t));
  const workTabs = tabs.filter(inWork);
  const work: NavView[] = [
    view("board", "Board", "Your tasks through the lifecycle", { section: "work", view: "board" }),
    ...workTabs.map(moduleView),
    view("repos", "Repos", "Repositories the swarm works in", { section: "work", view: "repos" }),
  ];
  const runs: NavView[] = [
    view("runs", "Runs", "Agent runs, live and recent, and their logs", { section: "runs", view: "runs" }),
    view("flows", "Flows", "Per task: every agent run it went through", { section: "runs", view: "flows" }),
    view("ondemand", "On Demand", "Analyse and test any PR, branch or task", { section: "runs", view: "ondemand" }),
  ];
  const insights: NavView[] = [
    view("usage", "Usage", "Tokens and cost per agent, model and day", { section: "insights", view: "usage" }),
    view("cost", "Cost Explorer", "Cost per run over time", { section: "insights", view: "cost" }),
    ...tabs.filter(inInsights).map(moduleView),
  ];
  const entry = (id: PrimaryId, label: string, hint: string, views: NavView[], to?: string): NavEntry => ({ id, label, hint, to: to ?? views[0].to, views });
  return {
    primary: [
      entry("work", "Work", workTabs.length ? `The board, ${workTabs.map((t) => t.label.toLowerCase()).join(", ")} and repositories` : "The board and repositories", work),
      entry("runs", "Runs", "Live and recent agent runs", runs),
      entry("inbox", "Inbox", "Gates and questions waiting for you", [], buildPath({ section: "inbox", view: "inbox" })),
      entry("insights", "Insights", "Usage, cost and module dashboards", insights),
      entry("settings", "Settings", "Harnesses, connectors, projects, workflow, agents, schedules, modules", [], buildPath({ section: "settings", view: "" })),
    ],
    modules: tabs.filter((t) => !inInsights(t) && !inWork(t)).map((t) => ({ id: t.id, label: t.label, hint: t.hint ?? "", to: buildPath({ section: "modules", view: t.id }), views: [] })),
  };
}

/** The screen a route shows. A route to a module tab that is not there (its module is off) shows the board. */
export function screenOf(route: Route, tabs: NavTab[]): Screen {
  switch (route.section) {
    case "work":
      // A view of Work that is not the board or the repositories is the tab of a module that sits there.
      if (route.view !== "board" && route.view !== "repos" && tabs.some((t) => inWork(t) && t.id === route.view)) return { kind: "module", id: route.view };
      return { kind: "core", id: route.view === "repos" ? "repos" : "board" };
    case "runs":
      return { kind: "core", id: route.view === "ondemand" ? "ondemand" : "runs" };
    case "inbox":
      return { kind: "core", id: "inbox" };
    case "insights":
      return { kind: "core", id: "insights" };
    case "settings":
      return { kind: "core", id: "settings" };
    case "modules":
      return tabs.some((t) => t.id === route.view) ? { kind: "module", id: route.view } : { kind: "core", id: "board" };
  }
}

export interface ActiveNav {
  /** The sidebar entry that is current: a primary id, or the id of a Modules entry. */
  entry: string;
  /** The primary item whose views are shown above the screen, if any. */
  primary: PrimaryId | null;
  /** The view that is current among them. */
  view: string | null;
}

/** Which navigation entry and view a route belongs to. */
export function activeNav(route: Route, tabs: NavTab[]): ActiveNav {
  const screen = screenOf(route, tabs);
  if (screen.kind === "module") {
    const tab = tabs.find((t) => t.id === screen.id) as NavTab;
    if (inWork(tab)) return { entry: "work", primary: "work", view: tab.id };
    return inInsights(tab) ? { entry: "insights", primary: "insights", view: tab.id } : { entry: tab.id, primary: null, view: null };
  }
  switch (screen.id) {
    case "board":
    case "repos":
      return { entry: "work", primary: "work", view: screen.id };
    case "runs":
      return { entry: "runs", primary: "runs", view: route.view === "flows" ? "flows" : "runs" };
    case "ondemand":
      return { entry: "runs", primary: "runs", view: "ondemand" };
    case "inbox":
      return { entry: "inbox", primary: "inbox", view: null };
    case "insights":
      return { entry: "insights", primary: "insights", view: route.view === "cost" ? "cost" : "usage" };
    case "settings":
      return { entry: "settings", primary: "settings", view: null };
  }
}

/** The title and hint of what a route shows. */
export function pageMeta(route: Route, tabs: NavTab[], nav: NavModel = buildNav(tabs)): { title: string; hint: string } {
  const a = activeNav(route, tabs);
  const primary = nav.primary.find((p) => p.id === a.entry);
  if (primary) {
    const v = primary.views.find((x) => x.id === a.view);
    return v && primary.views.length > 1 ? { title: primary.label, hint: v.hint } : { title: primary.label, hint: primary.hint };
  }
  const m = nav.modules.find((x) => x.id === a.entry);
  return m ? { title: m.label, hint: m.hint } : { title: "", hint: "" };
}

export const SECTIONS: readonly Section[] = ["work", "runs", "inbox", "insights", "settings", "modules"];
