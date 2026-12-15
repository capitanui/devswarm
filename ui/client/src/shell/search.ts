/**
 * The command palette's list and its search: places to go (navigation
 * entries, their views, module tabs, settings sections), work items, runs
 * and a few actions. Pure — the palette component only shows the result.
 */
import { buildPath } from "./router";
import type { NavModel } from "./navModel";

export type CommandGroup = "Go to" | "Settings" | "Work items" | "Runs" | "Actions";

export interface Command {
  id: string;
  group: CommandGroup;
  title: string;
  /** A second line: what it is, or where it leads. */
  subtitle?: string;
  /** Words it is also found by. */
  keywords?: string;
  /** Where it leads … */
  to?: string;
  /** … or what it does (the shell knows the action ids). */
  action?: string;
}

export interface CommandSources {
  nav: NavModel;
  settings: { id: string; label: string; hint?: string }[];
  features: { key: string; title?: string; stage?: string }[];
  runs: { id: string; label: string; agentName?: string; agent?: string; status: string; target?: { type: string; key?: string } }[];
}

export const GROUP_ORDER: readonly CommandGroup[] = ["Go to", "Settings", "Work items", "Runs", "Actions"];

export function buildCommands(src: CommandSources): Command[] {
  const out: Command[] = [];
  for (const e of src.nav.primary) {
    out.push({ id: `go:${e.id}`, group: "Go to", title: e.label, subtitle: e.hint, to: e.to });
    // The first view is where the entry itself leads.
    for (const v of e.views.slice(1)) out.push({ id: `go:${e.id}/${v.id}`, group: "Go to", title: v.label, subtitle: `${e.label} — ${v.hint}`, to: v.to });
  }
  for (const m of src.nav.modules) out.push({ id: `go:module/${m.id}`, group: "Go to", title: m.label, subtitle: m.hint || "Module", to: m.to });
  for (const s of src.settings) out.push({ id: `settings:${s.id}`, group: "Settings", title: s.label, subtitle: s.hint, keywords: "settings", to: buildPath({ section: "settings", view: s.id }) });
  for (const f of src.features) {
    out.push({ id: `item:${f.key}`, group: "Work items", title: f.key, subtitle: [f.title, f.stage].filter(Boolean).join(" · "), to: buildPath({ section: "work", view: "board", item: f.key }) });
  }
  for (const r of src.runs) {
    const who = r.agentName ?? r.agent ?? "run";
    out.push({
      id: `run:${r.id}`,
      group: "Runs",
      title: `${who} — ${r.label}`,
      subtitle: [r.target?.key, r.status, r.id].filter(Boolean).join(" · "),
      keywords: `${r.agent ?? ""} ${r.id}`,
      to: buildPath({ section: "runs", view: "runs", runId: r.id }),
    });
  }
  out.push({ id: "action:new-task", group: "Actions", title: "New task", subtitle: "Add a task that is not on the tracker yet", action: "new-task" });
  out.push({ id: "action:refresh", group: "Actions", title: "Refresh", subtitle: "Fetch fresh data for this screen", action: "refresh" });
  out.push({ id: "action:theme", group: "Actions", title: "Switch theme", subtitle: "System, light or dark", keywords: "dark light appearance", action: "theme" });
  return out;
}

/** How well one word of the query matches a command; 0 = not at all. */
function wordScore(word: string, c: Command): number {
  const title = c.title.toLowerCase();
  if (title === word) return 100;
  if (title.startsWith(word)) return 80;
  if (title.split(/[\s\-_/—·]+/).some((w) => w.startsWith(word))) return 60;
  if (title.includes(word)) return 45;
  // A keyword says what the command is ("settings" for a section), so it counts for more than a word of the description.
  if ((c.keywords ?? "").toLowerCase().split(/\s+/).some((w) => w && w.startsWith(word))) return 40;
  const rest = (c.subtitle ?? "").toLowerCase();
  if (rest.split(/[\s\-_/—·]+/).some((w) => w.startsWith(word))) return 30;
  if (rest.includes(word)) return 20;
  // The letters in order, anywhere in the title ("stg" finds "Settings").
  let at = 0;
  for (const ch of word) {
    at = title.indexOf(ch, at);
    if (at < 0) return 0;
    at++;
  }
  return word.length >= 2 ? 8 : 0;
}

/**
 * The commands that match a query, best first. Every word of the query must
 * match. An empty query gives the places to go, then the rest in order.
 */
export function searchCommands(commands: Command[], query: string, limit = 40): Command[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return commands.slice(0, limit);
  const scored: { c: Command; score: number; at: number }[] = [];
  commands.forEach((c, at) => {
    let total = 0;
    for (const w of words) {
      const s = wordScore(w, c);
      if (!s) return;
      total += s;
    }
    scored.push({ c, score: total, at });
  });
  return scored
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, limit)
    .map((s) => s.c);
}

/** The matches grouped for display, groups in their fixed order, each keeping the ranking inside it. */
export function groupCommands(commands: Command[]): { group: CommandGroup; items: Command[] }[] {
  return GROUP_ORDER.map((group) => ({ group, items: commands.filter((c) => c.group === group) })).filter((g) => g.items.length > 0);
}
