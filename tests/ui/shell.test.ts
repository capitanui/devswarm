/**
 * The application shell (UI redesign, build step 2), without a browser:
 *
 *   1. the path router — every address parses to a route and builds back to
 *      the same address; the addresses of before the router redirect;
 *   2. the navigation model — five items, the Modules group, which screen a
 *      route shows, with module tabs taken from data (none is named here);
 *   3. the command palette's search;
 *   4. the theme choice and today's spend;
 *   5. the shell's components rendered to static markup: links with real
 *      addresses, aria-current, the dialog/combobox/listbox roles;
 *   6. what an agent is called and does is taken from the server's config,
 *      and the screens of the core flow name no agent themselves;
 *   7. the error boundary round each routed screen: an error thrown while a
 *      screen renders becomes a message with a retry, and is forgotten when
 *      the address shows something else.
 *
 * Nothing is drawn: this checks structure and behaviour, not appearance.
 * Run: npm test (or npx tsx --tsconfig tests/ui/tsconfig.json tests/ui/shell.test.ts).
 */
import assert from "node:assert/strict";

import { HOME, buildPath, legacyHashToPath, parsePath, sameRoute, type Route } from "../../ui/client/src/shell/router.ts";
import { activeNav, buildNav, pageMeta, screenOf, type NavTab } from "../../ui/client/src/shell/navModel.ts";
import { buildCommands, groupCommands, searchCommands } from "../../ui/client/src/shell/search.ts";
import { nextThemeChoice, resolveTheme, isThemeChoice } from "../../ui/client/src/shell/theme.ts";
import { spendToday } from "../../ui/client/src/shell/spend.ts";
import { spendText, StatusStrip } from "../../ui/client/src/shell/StatusStrip.tsx";
import { Nav } from "../../ui/client/src/shell/Nav.tsx";
import { ViewTabs } from "../../ui/client/src/shell/ViewTabs.tsx";
import { CommandPalette } from "../../ui/client/src/shell/CommandPalette.tsx";
import { ThemeSwitch } from "../../ui/client/src/shell/ThemeSwitch.tsx";
import { ErrorBoundary, errorText, type ErrorBoundaryState } from "../../ui/client/src/shell/ErrorBoundary.tsx";
import { createElement, lazy, renderToStaticMarkup } from "../../ui/client/src/shell/testing.ts";
import { STREAM_BUDGET, StreamBudget, type SourceLike } from "../../ui/client/src/shell/streams.ts";
import { CandidateActions } from "../../ui/client/src/modules/teamPool/CandidateActions.tsx";
import { asComponent } from "../../ui/client/src/moduleView.ts";
import { fmtCostOf } from "../../ui/client/src/runTypes.ts";
import { agentInfosFrom, agentNameOf, agentSummaryOf } from "../../ui/client/src/shell/agentText.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

// ---------------------------------------------------------------------------
// 1. The router
// ---------------------------------------------------------------------------
const ADDRESSES: [string, Route][] = [
  ["/work", { section: "work", view: "board" }],
  ["/work/pool", { section: "work", view: "pool" }],
  ["/work/repos", { section: "work", view: "repos" }],
  ["/work/item/DEMO-12", { section: "work", view: "board", item: "DEMO-12" }],
  ["/runs", { section: "runs", view: "runs" }],
  ["/runs/ab12cd34", { section: "runs", view: "runs", runId: "ab12cd34" }],
  ["/runs/ab12cd34?node=toolu_01", { section: "runs", view: "runs", runId: "ab12cd34", node: "toolu_01" }],
  ["/runs/flows", { section: "runs", view: "flows" }],
  ["/runs/flows/DEMO-12", { section: "runs", view: "flows", flow: "DEMO-12" }],
  ["/runs/ondemand", { section: "runs", view: "ondemand" }],
  ["/inbox", { section: "inbox", view: "inbox" }],
  ["/insights", { section: "insights", view: "usage" }],
  ["/insights/cost", { section: "insights", view: "cost" }],
  ["/settings", { section: "settings", view: "" }],
  ["/settings/connectors", { section: "settings", view: "connectors" }],
  ["/modules/prs", { section: "modules", view: "prs" }],
  ["/modules/some-tab", { section: "modules", view: "some-tab" }],
  ["/runs?item=DEMO-12", { section: "runs", view: "runs", item: "DEMO-12" }],
  ["/runs/ab12cd34?node=t3&item=DEMO-12", { section: "runs", view: "runs", runId: "ab12cd34", node: "t3", item: "DEMO-12" }],
  ["/settings/agents?item=DEMO-12", { section: "settings", view: "agents", item: "DEMO-12" }],
  // Keys and ids are whatever the tracker and the harness make them.
  ["/work/item/%2312", { section: "work", view: "board", item: "#12" }],
  ["/work/item/org%2Frepo%2312", { section: "work", view: "board", item: "org/repo#12" }],
  ["/work/item/a%2Bb", { section: "work", view: "board", item: "a+b" }],
  ["/work/item/My%20task%201", { section: "work", view: "board", item: "My task 1" }],
  ["/work/item/%C3%98K-7", { section: "work", view: "board", item: "ØK-7" }],
  ["/runs/flows/org%2Frepo%2312", { section: "runs", view: "flows", flow: "org/repo#12" }],
  ["/runs?item=org%2Frepo%2312", { section: "runs", view: "runs", item: "org/repo#12" }],
  ["/runs/ab12cd34?node=call%20%231%2Fa&item=a%2Bb", { section: "runs", view: "runs", runId: "ab12cd34", node: "call #1/a", item: "a+b" }],
];
for (const [address, route] of ADDRESSES) {
  const [pathname, search = ""] = address.split("?");
  same(parsePath(pathname, search ? `?${search}` : ""), route, `${address} parses`);
  same(buildPath(route), address, `… and builds back to ${address}`);
}
same(parsePath("/"), HOME, "the root is the board");
same(parsePath("/work/"), HOME, "a trailing slash is ignored");
same(parsePath("/work/item/A%2FB"), { section: "work", view: "board", item: "A/B" }, "an encoded slash is part of the key, not a separator");
same(parsePath("/runs/ab12", "?node=%3Cscript%3E"), { section: "runs", view: "runs", runId: "ab12", node: "<script>" }, "any text is an id (it is shown as text, never as markup)");
same([parsePath("/runs/ab12", "?node=%01"), parsePath("/runs", `?item=${"k".repeat(300)}`)], [{ section: "runs", view: "runs", runId: "ab12" }, { section: "runs", view: "runs" }], "a control character or an over-long value in the query is dropped");
for (const bad of ["/nope", "/work/x/y", "/work/item", "/work/item/A/B", "/runs/a/b", "/inbox/x/y", "/insights/x", "/settings/a/b", "/modules", "/modules/a/b", "/runs/flows/a/b", "/%E0%A4%A", "/work/item/%00", "/work/item/%2E%2E", `/work/item/${"k".repeat(300)}`]) same(parsePath(bad), null, `${bad} is not an address`);
same(parsePath("/work/x"), { section: "work", view: "x" }, "a view of Work may be the tab of a module (the navigation decides whether it is there)");
ok(sameRoute({ section: "work", view: "board" }, HOME) && !sameRoute(HOME, { section: "work", view: "pool" }), "sameRoute compares addresses");
same(buildPath({ section: "runs", view: "flows", flow: "A B" }), "/runs/flows/A%20B", "segments are encoded");

// The addresses of before the router.
same(
  ["", "#", "#board", "#pool", "#repos", "#ondemand", "#agents", "#agents/ab12cd34", "#agents/flow", "#agents/flow/DEMO-12", "#settings", "#settings/connectors", "#prs", "#reviews", "#some-tab", "#/already", "#a/%E0%A4%A"].map(legacyHashToPath),
  [null, null, "/work", "/modules/pool", "/work/repos", "/runs/ondemand", "/runs", "/runs/ab12cd34", "/runs/flows", "/runs/flows/DEMO-12", "/settings", "/settings/connectors", "/modules/prs", "/modules/reviews", "/modules/some-tab", null, null],
  "every old hash address redirects to its new address",
);
for (const h of ["#board", "#agents/ab12cd34", "#agents/flow/DEMO-12", "#settings/connectors", "#prs", "#some-tab"]) ok(parsePath(...(legacyHashToPath(h) as string).split("?") as [string]) !== null, `${h} redirects to an address the router knows`);

// ---------------------------------------------------------------------------
// 2. The navigation model
// ---------------------------------------------------------------------------
const TABS: NavTab[] = [
  { id: "pool", label: "Team backlog", hint: "Team backlog you can claim", group: "work" },
  { id: "prs", label: "My pull requests", hint: "Your open pull requests", group: "codeHost" },
  { id: "alpha", label: "Alpha", hint: "A module tab", group: "system", icon: ["M1 1h2"] },
  { id: "beta", label: "Beta Dashboards", hint: "A module dashboard", group: "insights" },
  { id: "gamma", label: "Gamma", group: "system" },
];
const at = (address: string): Route => parsePath(...(address.split("?").map((p, i) => (i ? `?${p}` : p)) as [string, string])) as Route;
const nav = buildNav(TABS);
same(nav.primary.map((p) => [p.id, p.label, p.to]), [["work", "Work", "/work"], ["runs", "Runs", "/runs"], ["inbox", "Inbox", "/inbox"], ["insights", "Insights", "/insights"], ["settings", "Settings", "/settings"]], "the five navigation items, in order");
same(nav.primary.map((p) => p.views.map((v) => v.id)), [["board", "pool", "repos"], ["runs", "flows", "ondemand"], [], ["usage", "cost", "beta"], []], "the views inside each — a module's work tab is a view of Work, its insights tab a view of Insights");
same(nav.modules.map((m) => [m.id, m.to]), [["prs", "/modules/prs"], ["alpha", "/modules/alpha"], ["gamma", "/modules/gamma"]], "the Modules group: the module tabs that are not a view of Work or Insights");
// With every module off: no Modules group, Work is the board and the repositories, nothing names a backlog or a pull-request list.
const bare = buildNav([]);
same([bare.modules, bare.primary.map((p) => p.views.map((v) => v.id))], [[], [["board", "repos"], ["runs", "flows", "ondemand"], [], ["usage", "cost"], []]], "without modules there is no Modules group, and Work has the board and the repositories");
ok(!/backlog|pool|pull request|review/i.test(JSON.stringify(bare)), "… and nothing in the navigation refers to a backlog, a pull-request list or review requests");
same(["/work/pool", "/modules/prs", "/modules/reviews", "/modules/pool"].map((a) => screenOf(at(a), []).id), ["board", "board", "board", "board"], "… their addresses show the board");
same(buildNav([{ id: "pool", label: "Team backlog", group: "work" }]).primary[0].hint, "The board, team backlog and repositories", "Work says what it holds");
for (const e of [...nav.primary, ...nav.modules, ...nav.primary.flatMap((p) => p.views)]) ok(parsePath(...(e.to.split("?") as [string])) !== null, `${e.label} leads to an address the router knows`);

same(
  ["/work", "/work/pool", "/work/repos", "/work/item/K-1", "/runs", "/runs/ab12", "/runs/flows/K-1", "/runs/ondemand", "/inbox", "/insights", "/insights/cost", "/settings/agents", "/modules/prs", "/modules/reviews", "/modules/alpha", "/modules/beta", "/modules/unknown", "/work/unknown", "/modules/pool"].map((a) => {
    const s = screenOf(at(a), TABS);
    return `${s.kind}:${s.id}`;
  }),
  ["core:board", "module:pool", "core:repos", "core:board", "core:runs", "core:runs", "core:runs", "core:ondemand", "core:inbox", "core:insights", "core:insights", "core:settings", "module:prs", "core:board", "module:alpha", "module:beta", "core:board", "core:board", "module:pool"],
  "every address shows a screen; a module tab that is not there falls back to the board",
);
same(
  ["/work/pool", "/runs/flows/K-1", "/runs/ondemand", "/inbox", "/insights/cost", "/modules/beta", "/modules/alpha", "/modules/prs", "/settings/server"].map((a) => activeNav(at(a), TABS)),
  [
    { entry: "work", primary: "work", view: "pool" },
    { entry: "runs", primary: "runs", view: "flows" },
    { entry: "runs", primary: "runs", view: "ondemand" },
    { entry: "inbox", primary: "inbox", view: null },
    { entry: "insights", primary: "insights", view: "cost" },
    { entry: "insights", primary: "insights", view: "beta" },
    { entry: "alpha", primary: null, view: null },
    { entry: "prs", primary: null, view: null },
    { entry: "settings", primary: "settings", view: null },
  ],
  "the navigation entry and view a route belongs to",
);
same([pageMeta(at("/work/pool"), TABS), pageMeta(at("/modules/alpha"), TABS), pageMeta(at("/inbox"), TABS)], [{ title: "Work", hint: "Team backlog you can claim" }, { title: "Alpha", hint: "A module tab" }, { title: "Inbox", hint: "Gates and questions waiting for you" }], "the title and hint of a screen");

// ---------------------------------------------------------------------------
// 3. Search
// ---------------------------------------------------------------------------
const SETTINGS = [
  { id: "environment", label: "Environment", hint: "Product name" },
  { id: "connectors", label: "Connectors", hint: "The MCP servers agents reach outside services through" },
  { id: "agents", label: "Agents", hint: "Prompts and tools" },
];
const commands = buildCommands({
  nav,
  settings: SETTINGS,
  features: [{ key: "DEMO-12", title: "Export totals are wrong", stage: "analyzing" }, { key: "DEMO-20", title: "Add a connector health page", stage: "in_review" }],
  runs: [
    { id: "ab12cd34", label: "Lifecycle Step", agentName: "FeatureAnalyst", agent: "feature-analyst", status: "running", target: { type: "feature", key: "DEMO-12" } },
    { id: "ef56ab78", label: "Review", agentName: "CodeReviewer", agent: "code-reviewer", status: "done", target: { type: "pr", key: "acme/app#7" } },
  ],
});
same(new Set(commands.map((c) => c.id)).size, commands.length, "command ids are unique");
ok(commands.every((c) => (c.to ? parsePath(...(c.to.split("?").map((p, i) => (i ? `?${p}` : p)) as [string, string])) !== null : !!c.action)), "every command leads to an address the router knows, or is an action");
const find = (q: string) => searchCommands(commands, q).map((c) => c.id);
same(find("DEMO-12").slice(0, 2), ["item:DEMO-12", "run:ab12cd34"], "a key finds the work item first, then its run");
same(commands.find((c) => c.id === "item:DEMO-12")?.to, "/work/item/DEMO-12", "… which opens at the item's address");
same([find("ef56")[0], commands.find((c) => c.id === "run:ef56ab78")?.to], ["run:ef56ab78", "/runs/ef56ab78"], "a run is found by its id");
same(find("reviewer")[0], "run:ef56ab78", "… and by its agent");
same(find("connectors")[0], "settings:connectors", "a settings section is found by name");
same(commands.find((c) => c.id === "settings:connectors")?.to, "/settings/connectors", "… and opens at its address");
same(find("settings agents")[0], "settings:agents", "every word of the query must match (keywords count)");
same(find("backlog")[0], "go:work/pool", "a view is found");
same(find("alpha")[0], "go:module/alpha", "a module tab is found");
same(find("CONNECTOR health"), ["item:DEMO-20"], "search ignores case and reads the subtitle");
same(find("stg").includes("go:settings"), true, "letters in order find a title");
same(find("zzzz"), [], "nothing matches nonsense");
same(searchCommands(commands, "").slice(0, 5).map((c) => c.id), ["go:work", "go:work/pool", "go:work/repos", "go:runs", "go:runs/flows"], "an empty query lists the places to go");
same(searchCommands(commands, "e", 3).length, 3, "the result is capped");
same(groupCommands(searchCommands(commands, "demo")).map((g) => g.group), ["Work items", "Runs"], "results are grouped, groups in a fixed order");
same(find("theme")[0], "action:theme", "actions are commands too");

// ---------------------------------------------------------------------------
// 4. Theme and spend
// ---------------------------------------------------------------------------
same([resolveTheme("system", true), resolveTheme("system", false), resolveTheme("light", true), resolveTheme("dark", false)], ["dark", "light", "light", "dark"], "the theme follows the system unless one is chosen");
same([nextThemeChoice("system"), nextThemeChoice("light"), nextThemeChoice("dark")], ["light", "dark", "system"], "the switch steps through the three choices");
same([isThemeChoice("dark"), isThemeChoice("blue"), isThemeChoice(null)], [true, false, false], "only the three choices are accepted from storage");

const NOW = new Date(2026, 2, 1, 15, 0, 0).getTime();
const today = (h: number) => new Date(2026, 2, 1, h, 0, 0).toISOString();
const spend = spendToday(
  [
    { id: "a", startedAt: today(9), usage: { costUsd: 1.25 } },
    { id: "a", startedAt: today(9), usage: { costUsd: 1.25 } },
    { id: "b", startedAt: today(10), usage: { costUsd: 0.5 } },
    { id: "c", startedAt: today(11) },
    { id: "d", startedAt: new Date(2026, 1, 28, 23, 0, 0).toISOString(), usage: { costUsd: 99 } },
    { id: "e", startedAt: "not a date", usage: { costUsd: 99 } },
  ],
  NOW,
);
same(spend, { costUsd: 1.75, runs: 2, unknown: 1 }, "today's spend: runs started today, each once; a run without a cost is counted as unknown");
same(spendText(spend).text, "Spend today: ≥ $1.75", "a partial figure is marked as a lower bound");
same([spendText({ costUsd: 0, runs: 0, unknown: 2 }).text, spendText({ costUsd: 0, runs: 0, unknown: 0 }).text, spendText({ costUsd: 3, runs: 1, unknown: 0 }).text, spendText(null).text], ["Spend today: unknown", "Spend today: $0.00", "Spend today: $3.00", "Spend today: …"], "an unknown cost is never shown as zero");

// ---------------------------------------------------------------------------
// 5. Components, as markup
// ---------------------------------------------------------------------------
const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;
const noop = (): void => undefined;

{
  const html = renderToStaticMarkup(
    createElement(Nav, {
      appName: "acme-swarm",
      model: nav,
      current: "runs",
      decor: { runs: { badges: [{ value: 2, title: "agent runs in progress" }], dot: { kind: "running", title: "2 agent runs in progress" } }, inbox: { badges: [{ value: 3, tone: "attn", title: "waiting for you" }] }, alpha: { icon: ["M1 1h2"] } },
      side: "left",
      collapsed: false,
      onToggleCollapsed: noop,
      onToggleSide: noop,
      onNewTask: noop,
    }),
  );
  ok(/<nav[^>]*aria-label="Main"/.test(html), "Nav: a labelled navigation landmark");
  for (const [label, href] of [["Work", "/work"], ["Runs", "/runs"], ["Inbox", "/inbox"], ["Insights", "/insights"], ["Settings", "/settings"], ["My pull requests", "/modules/prs"], ["Alpha", "/modules/alpha"], ["Gamma", "/modules/gamma"]]) {
    ok(new RegExp(`<a href="${href}"[^>]*>(?:(?!</a>).)*<span class="sb-label">${label}</span>`).test(html), `Nav: ${label} is a link to ${href}`);
  }
  same(count(html, /aria-current="page"/g), 1, "Nav: exactly one item is current");
  ok(/<a href="\/runs" class="sb-item is-on" aria-current="page"/.test(html), "… the one the route names");
  ok(html.indexOf(">Settings<") < html.indexOf(">Modules<") && html.indexOf(">Modules<") < html.indexOf(">My pull requests<"), "Nav: the Modules group follows the five items");
  ok(/role="img" aria-label="2 agent runs in progress"/.test(html), "Nav: a status dot has a text alternative");
  ok(/class="sb-count sb-count-attn"[^>]*>3<span class="sr-only"> waiting for you<\/span>/.test(html), "Nav: a count says what it counts");
  ok(/<button type="button" class="sb-icon-btn sb-collapse"[^>]*aria-label="Collapse the menu"[^>]*aria-expanded="true"/.test(html), "Nav: the collapse control is a labelled button");
  same(count(html, /<svg[^>]*aria-hidden="true"/g), count(html, /<svg/g), "Nav: every icon is hidden from assistive technology (its control carries the label)");
  ok(html.includes("acme-swarm") && html.includes("New Task"), "Nav: the product name and the new-task action");
  const collapsed = renderToStaticMarkup(createElement(Nav, { appName: "x", model: nav, current: "work", decor: {}, side: "right", collapsed: true, onToggleCollapsed: noop, onToggleSide: noop, onNewTask: noop }));
  ok(/class="sidebar sidebar-right is-collapsed"/.test(collapsed) && /aria-expanded="false"/.test(collapsed) && /title="Work"/.test(collapsed), "Nav collapsed: icons keep their names as titles");
}

{
  const html = renderToStaticMarkup(createElement(ViewTabs, { label: "Work", views: nav.primary[0].views, current: "pool", counts: { board: 4, pool: 0 } }));
  ok(/<nav class="view-tabs" aria-label="Work views">/.test(html), "ViewTabs: a labelled navigation");
  same([count(html, /<a href=/g), count(html, /aria-current="page"/g)], [3, 1], "… one link per view, one current");
  ok(/<a href="\/work\/pool" class="view-tab is-on" aria-current="page"/.test(html) && /Board<span class="tab-count">4<\/span>/.test(html) && !/Team backlog<span/.test(html), "… the current view and the counts above zero");
  same(renderToStaticMarkup(createElement(ViewTabs, { label: "Inbox", views: [], current: null })), "", "an item with one screen has no view tabs");
}

{
  const html = renderToStaticMarkup(
    createElement(StatusStrip, { title: "Runs", hint: "Live and recent agent runs", running: 2, pending: 3, spend, conn: { state: "live", label: "Live" }, lastUpdated: null, theme: "system", onTheme: noop, onRefresh: noop, onOpenPalette: noop }),
  );
  ok(/<h1 class="page-title">Runs<\/h1>/.test(html), "StatusStrip: the screen's title is the page heading");
  ok(/<a href="\/runs" class="strip-chip is-running"[^>]*>.*2 running<\/a>/.test(html), "… runs in progress, linking to Runs");
  ok(/<a href="\/inbox" class="strip-chip is-waiting"[^>]*>.*3 waiting<\/a>/.test(html), "… gates and questions waiting, linking to Inbox");
  ok(/<a href="\/insights" class="strip-chip"[^>]*>Spend today: ≥ \$1\.75<\/a>/.test(html), "… today's spend, linking to Insights");
  ok(/aria-haspopup="dialog"/.test(html) && /aria-label="Refresh"/.test(html) && /aria-label="Theme: System\. Switch to light\."/.test(html), "… the palette, refresh and theme controls are labelled buttons");
  const idle = renderToStaticMarkup(createElement(StatusStrip, { title: "Work", hint: "", running: 0, pending: 0, spend: null, conn: { state: "live", label: "Live" }, lastUpdated: null, theme: "dark", onTheme: noop, onRefresh: noop, onOpenPalette: noop }));
  ok(!/is-running|is-waiting/.test(idle) && /0 running/.test(idle) && /Spend today: …/.test(idle), "StatusStrip idle: zero is said in words, not by a missing colour");
}

{
  const html = renderToStaticMarkup(createElement(CommandPalette, { commands, onRun: noop, onClose: noop, initialQuery: "demo" }));
  ok(/<div class="cmdk" role="dialog" aria-modal="true" aria-label="Jump to">/.test(html), "CommandPalette: a modal dialog with a name");
  ok(/<input[^>]*role="combobox"[^>]*aria-expanded="true"[^>]*aria-controls="cmdk-list"[^>]*aria-activedescendant="cmdk-opt-item_DEMO-12"/.test(html), "… a combobox that controls the list and names the active option");
  ok(/<div class="cmdk-list" id="cmdk-list" role="listbox"/.test(html), "… whose list is a listbox");
  same([count(html, /role="option"/g), count(html, /aria-selected="true"/g)], [searchCommands(commands, "demo").length, 1], "… one option per match, one selected");
  ok(/id="cmdk-opt-item_DEMO-12" role="option" aria-selected="true"/.test(html), "… the first match");
  same([...html.matchAll(/role="group" aria-label="([^"]+)"/g)].map((m) => m[1]), ["Work items", "Runs"], "… grouped");
  const none = renderToStaticMarkup(createElement(CommandPalette, { commands, onRun: noop, onClose: noop, initialQuery: "zzzz" }));
  ok(/role="status">Nothing matches/.test(none) && !/aria-activedescendant/.test(none) && count(none, /role="option"/g) === 0, "CommandPalette: no match is said, and no option is active");
}

{
  const html = renderToStaticMarkup(createElement(ThemeSwitch, { choice: "dark", onChange: noop }));
  ok(/role="radiogroup" aria-label="Theme"/.test(html), "ThemeSwitch: a radio group");
  same([...html.matchAll(/role="radio" aria-checked="(true|false)"[^>]*>.*?<span>(\w+)<\/span>/g)].map((m) => [m[2], m[1]]), [["System", "false"], ["Light", "false"], ["Dark", "true"]], "… of the three choices, the chosen one checked");
}

// ---------------------------------------------------------------------------
// 6. Agents are named by the server, not by the client
// ---------------------------------------------------------------------------
{
  const infos = agentInfosFrom({
    "alpha-agent": { name: "AlphaAgent", description: "Analyzes a discovered Tracker issue or a task the human created (e.g. a regression — confirmed first). Reads the issue and the relevant repos. Then more." },
    "beta-agent": { description: "Owns the `review` stage." },
    "gamma-agent": null,
    "delta-agent": { name: 7, description: `One sentence that goes on and on ${"and on ".repeat(60)}without an end` },
  });
  same(Object.keys(infos), ["alpha-agent", "beta-agent", "gamma-agent", "delta-agent"], "agentInfosFrom keeps every agent the server lists");
  same([agentNameOf(infos, "alpha-agent"), agentNameOf(infos, "beta-agent"), agentNameOf(infos, "pr-helper"), agentNameOf(infos, null, "an agent"), agentNameOf(infos, "delta-agent")], ["AlphaAgent", "BetaAgent", "PrHelper", "an agent", "DeltaAgent"], "an agent is called what the server calls it; without a name, one is made from its id");
  same(agentSummaryOf(infos, "alpha-agent"), "Analyzes a discovered Tracker issue or a task the human created (e.g. a regression — confirmed first).", "the summary of an agent is the first sentence of its description (an abbreviation does not end it)");
  same([agentSummaryOf(infos, "beta-agent"), agentSummaryOf(infos, "gamma-agent"), agentSummaryOf(infos, "nobody"), agentSummaryOf(infos, null)], ["Owns the `review` stage.", "", "", ""], "… the whole of a one-sentence description; nothing when the server gave none");
  const long = agentSummaryOf(infos, "delta-agent");
  ok(long.length <= 260 && long.endsWith("…"), "… and an over-long sentence is cut");
  same([agentInfosFrom(null), agentInfosFrom("x"), agentInfosFrom([1])], [{}, {}, {}], "anything that is not a map of agents is no agents");

  // The screens of the core flow name no agent of this installation: not the ids of agents/, not their display names.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repo = path.resolve(here, "../..");
  const ids = fs.readdirSync(path.join(repo, "agents")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
  ok(ids.length >= 5, `(the agents of this checkout: ${ids.length})`);
  const names = new RegExp(`\\b(?:${[...ids, ...ids.map((id) => agentNameOf({}, id))].join("|")})\\b`);
  const FLOW = ["App.tsx", "appConfig.ts", "useRunning.tsx", "components/RunActivity.tsx", "components/NewTaskDialog.tsx", "components/OnDemand.tsx", "components/TestReport.tsx", "components/Drawer.tsx", "work/Board.tsx", "work/ActivityStrip.tsx", "work/HandoffTimeline.tsx", "work/handoff.ts", "work/activity.ts", "inbox/Inbox.tsx", "inbox/inboxModel.ts", "run/controls.ts", "run/Compare.tsx", "shell/agentText.ts", "shell/navModel.ts", "shell/search.ts"];
  for (const f of FLOW) {
    const src = fs.readFileSync(path.join(repo, "ui/client/src", f), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    same(names.exec(src)?.[0] ?? null, null, `${f} names no agent: names and descriptions come from the server's config`);
    ok(!/\bAGENT_DESC\b|\bSTAGE_NEXT_AGENT\b/.test(src), `${f} has no built-in agent table`);
  }
}

// ---------------------------------------------------------------------------
// 7. The error boundary
// ---------------------------------------------------------------------------
{
  // React's static renderer does not run boundaries, so the class is driven as React drives it:
  // getDerivedStateFromError on a throw, getDerivedStateFromProps on every render, render() for what is shown.
  const child = createElement("p", null, "the screen");
  const b = new ErrorBoundary({ name: "Runs", resetKey: "agents|r1", children: child });
  const shown = () => renderToStaticMarkup(createElement("div", null, b.render()));
  const apply = (patch: Partial<ErrorBoundaryState> | null) => {
    if (patch) b.state = { ...b.state, ...patch };
  };
  same([b.state.error, shown()], [null, "<div><p>the screen</p></div>"], "a screen that draws is shown as it is");

  apply(ErrorBoundary.getDerivedStateFromError(new TypeError("Cannot read properties of undefined (reading 'tokens')")));
  const html = shown();
  ok(/^<div><div class="screen-error" role="alert"><h2>Runs could not be shown<\/h2>/.test(html) && html.includes("Cannot read properties of undefined (reading &#x27;tokens&#x27;)") && !html.includes("the screen"), "a screen that throws while rendering is replaced by a message that names it and says what failed");
  ok(/<button type="button" class="btn btn-primary btn-sm">Try again<\/button>/.test(html) && />Reload the page<\/button>/.test(html), "… with a retry, and a reload as the last resort");
  same(ErrorBoundary.getDerivedStateFromProps({ name: "Runs", resetKey: "agents|r1" }, b.state), null, "the message stays while the address is the same (a re-render does not hide the error)");

  // Retry: the boundary's own state update, as the button makes it.
  const updates: unknown[] = [];
  b.setState = ((u: unknown) => void updates.push(u)) as typeof b.setState;
  b.retry();
  same(updates, [{ error: null }], "Try again clears the error, so the screen is drawn anew");
  apply(updates[0] as Partial<ErrorBoundaryState>);
  same(shown(), "<div><p>the screen</p></div>", "… and is shown if it draws this time");

  // Another address: the error of the screen before is not this screen's.
  apply(ErrorBoundary.getDerivedStateFromError("a string was thrown"));
  ok(shown().includes("a string was thrown"), "whatever is thrown — not only an Error — is caught and said");
  const moved = ErrorBoundary.getDerivedStateFromProps({ name: "Runs", resetKey: "agents|r2" }, b.state);
  same(moved, { error: null, resetKey: "agents|r2" }, "going to another address forgets the error");
  same([errorText(new Error("")), errorText(undefined), errorText({ code: 1 }), errorText("x")], ["Error", "An unexpected error", "An unexpected error", "x"], "the message of anything thrown");

  // The shell puts every routed screen in one.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const app = fs.readFileSync(path.resolve(here, "../../ui/client/src/App.tsx"), "utf8");
  const opened = app.indexOf("<ErrorBoundary name={meta.title");
  const closed = app.indexOf("</ErrorBoundary>", opened);
  const inside = app.slice(opened, closed);
  ok(opened > 0 && closed > opened && app.slice(opened, opened + 120).includes("resetKey={screenKey}"), "the shell wraps the routed screen in a boundary that resets with the address");
  for (const screen of ["<OnDemand", "<Settings", "<Repos", "<Agents", "<CostExplorer", "<UsageView", "<Inbox ", "<Board", "<Onboarding"]) ok(inside.includes(screen), `… ${screen.slice(1).trim()} is inside it`);
  ok(/<ErrorBoundary key=\{t\.id\}[^>]*>\s*<Suspense/.test(app) && /<ErrorBoundary name="This work item"[^>]*>\s*<Drawer/.test(app), "… each module tab and the work item over the screen have their own");
  ok(app.indexOf("<Nav") < opened && app.indexOf("<StatusStrip") < opened, "… and the navigation is outside all of them, so it stays when a screen fails");

  // The team backlog, the pull-request list and the review requests are module tabs: the shell does not contain
  // them, and their code is a chunk of its own, loaded when the module's tab is shown.
  const src = path.resolve(here, "../../ui/client/src");
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
  const coreFiles = walk(src).filter((f) => !f.startsWith(path.join(src, "modules") + path.sep));
  const staticImports = coreFiles.flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(/^import[^;]*?from\s+"([^"]+)"/gm)].filter((m) => /(^|\/)modules\//.test(m[1])).map((m) => `${path.relative(src, f)} → ${m[1]}`));
  same(staticImports, [], "no file of the shell imports a module's screen: nothing of a module is in the main bundle");
  const registry = fs.readFileSync(path.join(src, "moduleRegistry.tsx"), "utf8");
  for (const id of ["teamPool", "myPullRequests", "reviewRequests"]) {
    ok(new RegExp(`${id}: \\(\\) => import\\("\\./modules/${id}"\\)`).test(registry), `${id}: its tab is loaded on demand`);
    ok(fs.existsSync(path.join(src, "modules", id, "index.tsx")) && fs.readdirSync(path.join(src, "modules", id)).some((f) => f.endsWith(".css")), `… from its own directory, with its own style sheet`);
  }
  ok(!/usePrs|useReviews|TeamPool|MyPrs|<Reviews|"prs"|"reviews"|"pool"/.test(app), "the shell names none of the three");
  // … and so are their styles: a class only a module's screens use is defined in the module's sheets, not in the core's.
  const moduleFiles = walk(path.join(src, "modules"));
  const textOf = (files: string[]) => files.map((f) => fs.readFileSync(f, "utf8")).join("\n");
  const [coreText, moduleText] = [textOf(coreFiles), textOf(moduleFiles)];
  const names = (text: string, cls: string) => new RegExp(`(?<![\\w-])${cls}(?![\\w-])`).test(text);
  const coreSheets = ["styles.css", "shell/shell.css", "work/work.css", "inbox/inbox.css", "settings/settings.css", "run/run.css", "cost/cost.css"];
  const coreClasses = [...new Set(coreSheets.flatMap((f) => [...fs.readFileSync(path.join(src, f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)].map((m) => m[1])))];
  ok(coreClasses.length > 300, "the core's style sheets were read");
  same(coreClasses.filter((c) => c.length > 2 && names(moduleText, c) && !names(coreText, c)).sort(), [], "the core's style sheets define no class that only a module's screens use");
  ok(!/My PRs|PR Reviews|Team pool/i.test(coreSheets.map((f) => fs.readFileSync(path.join(src, f), "utf8")).join("\n")), "… and no heading in them names one of those views");
  for (const [id, file] of [["teamPool", "index.tsx"], ["myPullRequests", "index.tsx"], ["reviewRequests", "Reviews.tsx"]]) {
    ok(/^import "\.\.\/shared\.css";$/m.test(fs.readFileSync(path.join(src, "modules", id, file), "utf8")), `${id} loads what the optional views share (modules/shared.css) with its own chunk`);
  }
  ok(!/shared\.css/.test(coreText), "… which no file of the shell imports");

  // What can be done to a backlog issue is the team backlog's too: the drawer of a work item shows the buttons the
  // modules that are on give it, and has none of its own for a candidate.
  const drawer = fs.readFileSync(path.join(src, "components", "Drawer.tsx"), "utf8");
  ok(!/kind: "(claim|dismiss)"|>\s*Claim\s*<|>\s*Dismiss\s*</.test(drawer) && /\{moduleActions\}/.test(drawer), "the drawer has no Claim or Dismiss of its own: it shows what the modules add");
  ok(/lazyWorkItemActions\(m\.module, m\.pack\)/.test(app) && /workItemActions: CandidateActions/.test(fs.readFileSync(path.join(src, "modules", "teamPool", "index.tsx"), "utf8")), "… which the shell asks of the modules the server runs, and the team backlog provides");
  const item = (over: Record<string, unknown>) => ({ key: "ABC-1", title: "T", stage: "candidate", ...over }) as never;
  const sent: unknown[] = [];
  const actions = (over: Record<string, unknown>) => renderToStaticMarkup(createElement(CandidateActions, { feature: item(over), busy: false, intent: (i) => void sent.push(i) }));
  ok(/Claim/.test(actions({})) && /Dismiss/.test(actions({})), "a candidate gets Claim and Dismiss");
  ok(/Claim/.test(actions({ dismissed: true })) && !/Dismiss/.test(actions({ dismissed: true })), "… a dismissed one only Claim");
  same(actions({ stage: "implementing" }), "", "… and a work item of the lifecycle nothing");
}

// ---------------------------------------------------------------------------
// 8. Found in the browser: a module's failure stays on its own screen; a
//    module may give views that load on first use; the page's event streams
//    stay within what a browser allows; a cost that is not known is not $0.
// ---------------------------------------------------------------------------
{
  // A module tab stays mounted while another screen is on show: its failure is not drawn there.
  const quiet = new ErrorBoundary({ name: "Reviews", quiet: true, children: createElement("p", null, "the tab") });
  quiet.state = { ...quiet.state, ...ErrorBoundary.getDerivedStateFromError(new Error("boom")) };
  same(quiet.render(), null, "a mounted screen that is not on show does not draw its failure over the one that is");
  const loud = new ErrorBoundary({ name: "Reviews", quiet: false, children: createElement("p", null, "the tab") });
  loud.state = { ...loud.state, ...ErrorBoundary.getDerivedStateFromError(new Error("boom")) };
  ok(renderToStaticMarkup(createElement("div", null, loud.render())).includes("Reviews could not be shown"), "… and says so once the person goes to it");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const app = fs.readFileSync(path.resolve(here, "../../ui/client/src/App.tsx"), "utf8");
  ok(/<ErrorBoundary key=\{t\.id\}[^>]*quiet=\{shownTab !== t\.id\}/.test(app), "the shell keeps a module tab's failure quiet unless that tab is the one on show");

  // A view a module gives may itself be loaded on first use.
  const Plain = (p: { label: string }) => createElement("b", null, p.label);
  same(asComponent(Plain), Plain, "a module's plain component is used as it is");
  const Lazy = lazy(async () => ({ default: Plain }));
  const wrapped = asComponent(Lazy);
  ok(typeof wrapped === "function" && (wrapped as unknown) !== (Lazy as unknown), "a module's lazy component is drawn by a plain one (React refuses a lazy that resolves to a lazy)");

  // The stream budget.
  interface Fake extends SourceLike {
    url: string;
    closed: boolean;
    failed: number;
    readyState: number;
    fire(type: string): void;
  }
  const made: Fake[] = [];
  const make = (url: string): Fake => {
    const listeners = new Map<string, ((e: unknown) => void)[]>();
    const f: Fake = {
      url,
      closed: false,
      failed: 0,
      readyState: 1,
      onerror: null,
      close() {
        f.closed = true;
        f.readyState = 2;
      },
      addEventListener(type, fn) {
        listeners.set(type, [...(listeners.get(type) ?? []), fn]);
      },
      fire(type) {
        for (const fn of listeners.get(type) ?? []) fn({ type });
      },
    };
    f.onerror = (() => void f.failed++) as Fake["onerror"];
    made.push(f);
    return f;
  };
  same(STREAM_BUDGET, 4, "a page keeps four streams: of a browser's six connections to one origin, two stay free for requests");
  const budget = new StreamBudget<Fake>(make);
  const features = budget.acquire("/api/stream", "work");
  const lists = ["/api/prs/stream", "/api/reviews/stream", "/api/pool/stream"].map((u) => budget.acquire(u));
  same(budget.open, 4, "streams are opened up to the budget");
  let refused = "";
  try {
    budget.acquire("/api/more/stream");
  } catch (e) {
    refused = (e as Error).message;
  }
  ok(/polled instead/.test(refused) && budget.open === 4 && made.length === 4, "one more list is not opened: the caller is told, and polls");
  const trace = budget.acquire("/api/runs/r1/trace/stream", "run");
  same([budget.open, lists[2].closed, lists[2].failed, lists[0].closed, features.closed, trace.closed], [4, true, 1, false, false, false], "the run on screen takes the place of the newest list, which is closed and told as a failed stream is");
  trace.close();
  same([budget.open, trace.closed], [3, true], "closing a stream gives its place back");
  budget.acquire("/api/pool/stream");
  same(budget.open, 4, "… to the next one that asks");
  // A stream the browser gave up on holds no connection.
  lists[0].readyState = 2;
  lists[0].closed = true;
  lists[0].fire("error");
  same(budget.open, 3, "a stream the browser closed for good no longer counts");
  // A second run (the compare screen) pushes out lists, never the work items before the lists.
  budget.acquire("/api/runs/a/trace/stream", "run");
  budget.acquire("/api/runs/b/trace/stream", "run");
  budget.acquire("/api/runs/c/trace/stream", "run");
  ok(!features.closed && budget.open === 4, "lists go before the work items do");
  budget.acquire("/api/runs/d/trace/stream", "run");
  ok(features.closed && features.failed === 1 && budget.open === 4, "… which go only when every other place holds a run");
  let full = false;
  try {
    budget.acquire("/api/runs/e/trace/stream", "run");
  } catch {
    full = true;
  }
  ok(full, "a run is refused when every place holds a run");
  budget.closeAll();
  ok(budget.open === 0 && made.every((m) => m.closed), "leaving the page closes every stream, so a page kept for the Back button holds no connection");
  for (const file of ["api.ts", "modules/myPullRequests/prApi.ts", "modules/reviewRequests/reviewTypes.ts", "run/useTrace.ts"]) {
    const src = fs.readFileSync(path.resolve(here, "../../ui/client/src", file), "utf8");
    ok(!/new EventSource\(/.test(src) && /openEventSource\(/.test(src), `${file} opens its stream within the budget`);
  }

  // The style rules behind what was cut off, unreadable or unreachable in a browser.
  const css = (file: string) => fs.readFileSync(path.resolve(here, "../../ui/client/src", file), "utf8").replace(/\s+/g, " ");
  const shellCss = css("shell/shell.css");
  const runCss = css("run/run.css");
  const baseCss = css("styles.css");
  const stCss = css("settings/settings.css");
  ok(/@media \(max-width: 860px\) \{ \.sidebar \{ width: var\(--nav-width-collapsed\); \} \}/.test(shellCss), "a narrow screen gets the icon rail, whatever the stored width of the menu");
  ok(/:where\(a\) \{ color: var\(--color-accent-fg\); \}/.test(shellCss), "a link without a class of its own follows the theme");
  ok(/\.content \{ position: relative; \}/.test(shellCss), "screen-reader-only text is held by the screen's box, so the document is never taller than the window");
  ok(/\.section-head \{[^}]*color: var\(--color-text\);/.test(baseCss) && !/\.section-head[^{]*\{[^}]*color: var\(--color-on-bright\)/.test(baseCss), "a section header on a card uses the theme's text colour, not the one for bright fills");
  ok(!/[;{] color: var\(--accent\);/.test(baseCss), "accent-coloured text uses the readable accent token");
  ok(/@media \(max-width: 900px\) \{ \.run-page \{ overflow-y: auto; \}/.test(runCss) && /\.run-body \{ flex: none;/.test(runCss), "on a narrow screen the run page scrolls as a whole and its panes keep a usable height");
  ok(runCss.lastIndexOf("@media (max-width: 600px) { .wf-row {") > runCss.indexOf(".wf-row { /*"), "the phone layout of the timeline comes after the rule it replaces");
  ok(/@container \(max-width: 300px\) \{ \.wf-tick:nth-child\(even\) \{ display: none; \} \}/.test(runCss), "a narrow time axis shows every other label");
  ok(/@media \(max-width: 860px\) \{.*\.st-nav-list \{ flex-direction: row; flex-wrap: wrap;/.test(stCss) && /\.st-table \{ display: block; overflow-x: auto; \}/.test(stCss), "on a narrow screen the settings sections are a strip of links and a wide table scrolls inside its card");
  const waterfall = fs.readFileSync(path.resolve(here, "../../ui/client/src/run/Waterfall.tsx"), "utf8");
  ok(waterfall.indexOf('className="wf-zoom"') < waterfall.indexOf('className="wf-cell wf-time" role="columnheader"'), "the timeline's zoom buttons sit beside the Step heading, not over the axis labels");

  // Honest totals in the lists.
  same([fmtCostOf({ costUsd: 0, totalTokens: 50_000 }), fmtCostOf({ costUsd: 0, totalTokens: 0 }), fmtCostOf({ costUsd: 0.5, totalTokens: 10 }), fmtCostOf(undefined)], ["unknown", "$0", "$0.50", "—"], "a cost of zero beside used tokens is written as unknown, never as $0");
}

console.log(`ui shell: ok — ${checks} checks`);
