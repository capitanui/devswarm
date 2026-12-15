/**
 * Starting a pack of your own from a copy of the demo pack.
 *
 *   npx tsx engine/cli.ts pack new <name>
 *
 * The demo pack is the pack under packs/ whose pack.json says
 * `"template": true` (the core names no pack, so that is how it is found).
 * `pack new` copies it to packs/<name> and renames, consistently and in one
 * pass over every text file and every file name, what has to be unique among
 * everything installed:
 *
 *   the pack's name      <name>                       (the directory, `name:` in pack.ts, every `packs/<name>/…` path)
 *   each module's id     <name> in camelCase          (with it the switch `modules.<id>.enabled`, the config block,
 *                                                      the tab id, the id of `serverModule`)
 *   its title            <name> as words              ("Acme Reports": the module's title, the tab's label)
 *   its files, routes    <name> as it is              (`engine/<name>-cli.ts`, `/api/<name>`, the CSS classes)
 *   its types, constants <name> in PascalCase / UPPER_SNAKE_CASE
 *   each agent           <name>-<what it was called>  (an agent already named after the module follows the module)
 *
 * The module id of the demo is found in the demo's own declaration, and every
 * spelling of it is replaced by the same spelling of the new one; which
 * spelling a lower-case occurrence gets is read from what is next to it (a
 * dash, a file extension or `/api/` before it: the name as it is; an
 * underscore: snake_case; a word of a sentence in a Markdown file: the name
 * as lower-case words; otherwise camelCase). A template with more than one
 * module gets `<name>` + the module's old id for each.
 *
 * What the copy does is still what the demo does — the logic, the prompts and
 * the screen are the author's to replace. What is guaranteed is that the copy
 * is a pack of its own: it compiles against the core, its tests pass, and it
 * can be enabled next to the demo without the two sharing a module id, a
 * config block, a route, an agent or a file of state.
 *
 * Nothing of the copy is run here, nothing is enabled, and packs/<name> is
 * ignored by git like any pack put there on this machine. Node built-ins and
 * engine/pack-install.ts only (see its header for why).
 */
import fs from "node:fs";
import path from "node:path";

import { CHECKOUT, NOT_COPIED, describePack, listInstalled, type PackContents } from "./pack-install.js";

/** A name `pack new` takes: lower-case words of letters and digits joined by single dashes, starting with a letter. */
export const NEW_PACK_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const NAME_MAX = 40;

/** Files whose text is rewritten; every other file is copied as it is. */
const TEXT_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|css|html|txt|ya?ml)$/;
const CODE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const PROSE_FILE = /\.md$/;

/** How a text is read: code (an object key must stay one), prose (a word of a sentence), or neither (a path, JSON, CSS). */
export type TextKind = "code" | "prose" | "plain";
export const textKind = (file: string): TextKind => (CODE_FILE.test(file) ? "code" : PROSE_FILE.test(file) ? "prose" : "plain");

export interface NameForms {
  /** acmeReports */
  camel: string;
  /** AcmeReports */
  pascal: string;
  /** Acme Reports */
  title: string;
  /** acme-reports */
  kebab: string;
  /** acme_reports */
  snake: string;
  /** ACME_REPORTS */
  upper: string;
}

const cap = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);

/** The spellings of a name given as its words (lower case). */
export function nameForms(words: string[]): NameForms {
  return {
    camel: words.map((w, i) => (i ? cap(w) : w)).join(""),
    pascal: words.map(cap).join(""),
    title: words.map(cap).join(" "),
    kebab: words.join("-"),
    snake: words.join("_"),
    upper: words.join("_").toUpperCase(),
  };
}

/** The words of an id written in camelCase, kebab-case or snake_case, in lower case. */
export function wordsOf(id: string): string[] {
  return id
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean);
}

export interface Rename {
  what: "pack" | "module" | "config block" | "title" | "agent" | "command";
  from: string;
  to: string;
}

/** Ids that are taken already, which the caller may know better than the files say (the core's own modules, config blocks and agents). */
export interface Taken {
  modules?: string[];
  configBlocks?: string[];
  agents?: string[];
  commands?: string[];
}

export interface NewPackPlan {
  name: string;
  /** The pack that is copied; "" when there is none. */
  template: string;
  /** The new module's title (the name as words). */
  title: string;
  renames: Rename[];
  /** Why the pack cannot be created. Empty = it can. */
  problems: string[];
  /** Rewrites a text, or one segment of a path. */
  rewrite: (text: string, kind?: TextKind) => string;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Token =
  | { text: string; kind: "pack" }
  | { text: string; kind: "own"; to: string }
  | { text: string; kind: "camel" | "pascal" | "upper" | "kebab" | "snake" | "title"; to: NameForms; single: boolean };

/** One pass over a text: every token is replaced where it stands, and nothing that was written is looked at again. */
function replacer(tokens: Token[], name: string): (text: string, kind?: TextKind) => string {
  const byText = new Map<string, Token>();
  for (const t of tokens) if (t.text && !byText.has(t.text)) byText.set(t.text, t);
  const sorted = [...byText.keys()].sort((a, b) => b.length - a.length);
  if (!sorted.length) return (text) => text;
  const re = new RegExp(sorted.map(escapeRe).join("|"), "g");
  return (text, kind = "plain") =>
    text.replace(re, (match: string, offset: number, whole: string) => {
      const t = byText.get(match)!;
      const prev = whole.charAt(offset - 1);
      const rest = whole.slice(offset + match.length, offset + match.length + 12);
      const next = rest.charAt(0);
      const inWord = /[\w-]/.test(prev) || /[\w-]/.test(next);
      if (t.kind === "pack") return inWord ? match : name;
      if (t.kind === "own") {
        if (inWord) return match;
        // An object key that is no longer an identifier is written as a string.
        const key = kind === "code" && /^\s*:(?!:)/.test(rest) && !/["'`.?]/.test(prev) && !/^[A-Za-z_$][\w$]*$/.test(t.to);
        return key ? JSON.stringify(t.to) : t.to;
      }
      if (t.kind === "upper") return t.to.upper;
      if (t.kind === "kebab") return t.to.kebab;
      if (t.kind === "snake") return t.to.snake;
      if (t.kind === "title") return t.to.title;
      if (t.kind === "pascal") return t.single && !/[A-Za-z0-9_]/.test(prev) && !/[A-Za-z0-9_]/.test(next) ? t.to.title : t.to.pascal;
      // The id as it is written in the declaration. One lower-case word is also the spelling of a file, a route and a class.
      if (!t.single) return t.to.camel;
      if (prev === "-" || next === "-") return t.to.kebab;
      if (prev === "_" || next === "_") return t.to.snake;
      if (/^\.(?:test\.|spec\.)?(?:tsx?|jsx?|mjs|cjs|css|md|json)\b/.test(rest)) return t.to.kebab;
      if (whole.slice(Math.max(0, offset - 5), offset) === "/api/") return t.to.kebab;
      // In a sentence ("prints the … the tab shows") it is a word, not an identifier.
      if (kind === "prose" && /^[\s(]?$/.test(prev) && /^(?:[\s,;!?)]|\.(?:\s|$)|$)/.test(rest)) return t.to.title.toLowerCase();
      return t.to.camel;
    });
}

/** The pack `pack new` copies: the one under packs/ whose pack.json says `"template": true`. */
export function templatePacks(checkout: string = CHECKOUT): string[] {
  return listInstalled(checkout).filter((p) => p.template && !p.linked).map((p) => p.name);
}

/** What `pack new <name>` would do, and what is in the way. Reads; writes nothing. */
export function planNewPack(name: string, opts: { checkout?: string; taken?: Taken } = {}): NewPackPlan {
  const checkout = opts.checkout ?? CHECKOUT;
  const plan: NewPackPlan = { name, template: "", title: "", renames: [], problems: [], rewrite: (text) => text };
  if (typeof name !== "string" || !NEW_PACK_NAME.test(name) || name.length > NAME_MAX) {
    plan.problems.push(`'${name}' is not a name for a new pack: lower-case letters and digits, words joined by single dashes, starting with a letter, at most ${NAME_MAX} characters (for instance acme, or acme-reports)`);
    return plan;
  }
  if (fs.lstatSync(path.join(checkout, "packs", name), { throwIfNoEntry: false })) {
    plan.problems.push(`packs/${name} exists already — choose another name, or remove it first (npx tsx engine/cli.ts pack remove ${name})`);
    return plan;
  }
  const templates = templatePacks(checkout);
  if (templates.length !== 1) {
    plan.problems.push(templates.length ? `more than one pack under packs/ says "template": true in its pack.json (${templates.join(", ")}): only one can be the demo` : 'there is no demo pack to copy: none under packs/ says "template": true in its pack.json (the demo pack that ships with the swarm does)');
    return plan;
  }
  plan.template = templates[0];
  const described = describePack(path.join(checkout, "packs", plan.template));
  const contents: PackContents = described.contents;
  if (described.problems.length || !contents.modules.length) {
    plan.problems.push(`the demo pack packs/${plan.template} cannot be read${described.problems.length ? `: ${described.problems.join("; ")}` : ": it declares no module"}`);
    return plan;
  }

  const words = name.split("-");
  const forms = nameForms(words);
  plan.title = forms.title;
  const tokens: Token[] = [{ text: plan.template, kind: "pack" }];
  const moduleTo = new Map<string, NameForms>();
  for (const m of contents.modules) {
    const old = wordsOf(m.id);
    const to = contents.modules.length === 1 ? forms : nameForms([...words, ...old]);
    moduleTo.set(m.id, to);
    const from = nameForms(old);
    const single = old.length === 1;
    tokens.push({ text: m.id, kind: "camel", to, single }, { text: from.pascal, kind: "pascal", to, single }, { text: from.upper, kind: "upper", to, single });
    if (!single) tokens.push({ text: from.kebab, kind: "kebab", to, single }, { text: from.snake, kind: "snake", to, single }, { text: from.title, kind: "title", to, single });
    if (m.title && m.title !== from.pascal && m.title !== from.title) tokens.push({ text: m.title, kind: "title", to, single });
  }
  // An agent or a command that is not named after a module gets the pack's name in front.
  const follows = replacer(tokens, name);
  const own = [...contents.agents, ...contents.commands].filter((id) => follows(id) === id);
  for (const id of own) tokens.push({ text: id, kind: "own", to: `${name}-${id}` });
  plan.rewrite = replacer(tokens, name);

  plan.renames.push({ what: "pack", from: plan.template, to: name });
  for (const m of contents.modules) {
    const to = moduleTo.get(m.id)!;
    plan.renames.push({ what: "module", from: m.id, to: to.camel });
    if (m.configPath) plan.renames.push({ what: "config block", from: m.configPath, to: plan.rewrite(m.configPath) });
    plan.renames.push({ what: "title", from: m.title, to: plan.rewrite(m.title) });
  }
  for (const a of contents.agents) plan.renames.push({ what: "agent", from: a, to: plan.rewrite(a) });
  for (const c of contents.commands) plan.renames.push({ what: "command", from: c, to: plan.rewrite(c) });

  // Nothing the copy brings may be taken already: by the core, or by another pack that is here.
  const taken = { modules: new Set(opts.taken?.modules ?? []), configBlocks: new Set(opts.taken?.configBlocks ?? []), agents: new Set(opts.taken?.agents ?? []), commands: new Set(opts.taken?.commands ?? []) };
  const ids = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
    } catch {
      return [];
    }
  };
  for (const a of ids(path.join(checkout, "agents"))) taken.agents.add(a);
  for (const c of ids(path.join(checkout, "commands"))) taken.commands.add(c);
  for (const p of listInstalled(checkout)) {
    const other = describePack(path.join(checkout, "packs", p.name)).contents;
    for (const m of other.modules) {
      taken.modules.add(m.id);
      if (m.configPath) taken.configBlocks.add(m.configPath);
    }
    for (const a of other.agents) taken.agents.add(a);
    for (const c of other.commands) taken.commands.add(c);
  }
  const lists: Record<Rename["what"], Set<string> | undefined> = { pack: undefined, title: undefined, module: taken.modules, "config block": taken.configBlocks, agent: taken.agents, command: taken.commands };
  const made = new Set<string>();
  for (const r of plan.renames) {
    const key = `${r.what} ${r.to}`;
    if (lists[r.what]?.has(r.to)) plan.problems.push(`the ${r.what} '${r.to}' that a pack named '${name}' would bring is taken already — choose another name`);
    else if (r.what !== "title" && made.has(key)) plan.problems.push(`two ${r.what}s of the copy would be called '${r.to}' — choose another name`);
    made.add(key);
    if (r.what === "module" && !/^[a-z][A-Za-z0-9]*$/.test(r.to)) plan.problems.push(`'${r.to}' is not a module id`);
  }
  plan.problems = [...new Set(plan.problems)];
  return plan;
}

export interface NewPackResult {
  ok: boolean;
  name: string;
  /** Path of the new pack, from the checkout root. */
  path: string;
  /** The files written, relative to the pack. */
  files: string[];
  problems: string[];
}

function readme(plan: NewPackPlan): string {
  const rows = plan.renames.map((r) => `| ${r.what} | \`${r.from}\` | \`${r.to}\` |`);
  return [
    `# ${plan.name}`,
    "",
    `A pack started with \`npx tsx engine/cli.ts pack new ${plan.name}\`: a copy of the demo pack`,
    `(\`packs/${plan.template}\`) under names of its own. It still does what the demo does — replace`,
    "the logic, the agents' prompts and the screen with yours, and this page with what the pack is for.",
    "",
    "| | In the demo | Here |",
    "|---|---|---|",
    ...rows,
    "",
    "Enable it under **Settings → Modules** (the pack, then its module) and restart; or in",
    "`.swarm/config.json`:",
    "",
    "```json",
    JSON.stringify({ packs: [plan.name], modules: Object.fromEntries(plan.renames.filter((r) => r.what === "module").map((r) => [r.to, { enabled: true }])) }),
    "```",
    "",
    "`docs/PACKS.md` describes every part of a pack, file by file, on the demo; its README has the",
    "example of a lifecycle stage worked by an agent of the pack.",
    "",
    `This checkout's git ignores \`packs/${plan.name}/\`: make it a repository of its own`,
    `(\`git init packs/${plan.name}\`), or track it here by adding the line \`!/packs/${plan.name}/\``,
    "to `.gitignore`.",
    "",
  ].join("\n");
}

/** Write the pack a plan describes to packs/<name>. The registry is not rewritten here (`writeRegistry`). */
export function createPack(plan: NewPackPlan, checkout: string = CHECKOUT): NewPackResult {
  const rel = path.join("packs", plan.name);
  const result: NewPackResult = { ok: false, name: plan.name, path: rel, files: [], problems: [...plan.problems] };
  if (result.problems.length) return result;
  const packs = path.join(checkout, "packs");
  const from = path.join(packs, plan.template);
  const target = path.join(packs, plan.name);
  // Written beside the target and renamed into place, so a half-written pack is never under its name.
  const partial = path.join(packs, `.${plan.name}.new-${process.pid}`);
  fs.rmSync(partial, { recursive: true, force: true });
  try {
    const walk = (dir: string, to: string): void => {
      fs.mkdirSync(path.join(partial, to), { recursive: true });
      for (const e of fs.readdirSync(path.join(from, dir), { withFileTypes: true })) {
        if (NOT_COPIED.has(e.name) || e.isSymbolicLink()) continue;
        const src = dir ? `${dir}/${e.name}` : e.name;
        const dest = to ? `${to}/${plan.rewrite(e.name)}` : plan.rewrite(e.name);
        if (e.isDirectory()) walk(src, dest);
        else if (e.isFile()) {
          const file = path.join(from, src);
          if (result.files.includes(dest)) throw new Error(`two files of the demo would both become ${dest}`);
          if (TEXT_FILE.test(e.name)) fs.writeFileSync(path.join(partial, dest), plan.rewrite(fs.readFileSync(file, "utf8"), textKind(e.name)));
          else fs.copyFileSync(file, path.join(partial, dest));
          fs.chmodSync(path.join(partial, dest), fs.statSync(file).mode & 0o777);
          result.files.push(dest);
        }
      }
    };
    walk("", "");
    // The copy is a pack of its own: not the demo, and described as what it is.
    const manifestFile = path.join(partial, "pack.json");
    let manifest: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown>;
    } catch {
      /* no manifest in the demo: one is written */
    }
    delete manifest.template;
    manifest.description = `${plan.title}: started from a copy of the demo pack. Say here what it brings.`;
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
    if (!result.files.includes("pack.json")) result.files.push("pack.json");
    fs.writeFileSync(path.join(partial, "README.md"), readme(plan));
    if (!result.files.includes("README.md")) result.files.push("README.md");
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`${rel} exists already`);
    fs.renameSync(partial, target);
  } catch (err) {
    fs.rmSync(partial, { recursive: true, force: true });
    result.problems.push(`writing ${rel} failed: ${(err as Error).message}`);
    return result;
  }
  result.files.sort();
  result.ok = true;
  return result;
}
