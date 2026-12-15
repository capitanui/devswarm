/**
 * Installing and removing a pack.
 *
 * A pack is a directory under `packs/` of the checkout (docs/PACKS.md). This
 * file brings one there from a source a person names — a local folder, which
 * is copied, or a git repository, which is cloned (`git clone --depth 1`; the
 * clone keeps its `.git`, so the person can update it with git) — and takes
 * one away again.
 *
 *   stagePack(source)        fetch the source into a temporary directory and
 *                            say what it is: its name, what it brings, and
 *                            what is wrong with it. Nothing of the checkout
 *                            is touched.
 *   installStaged(staged)    put a staged pack at packs/<name> and rewrite
 *                            the registry (packs/index.ts).
 *   typecheckPack(name)      compile the installed pack against the core and
 *                            return what the compiler says about its files.
 *   removePack(name)         delete packs/<name> and rewrite the registry;
 *                            refused while the config lists the pack.
 *   listInstalled()          the packs found under packs/, each with where
 *                            it came from: shipped with the swarm (tracked
 *                            by this repository) or installed on this
 *                            machine.
 *
 * (Starting a pack of your own from a copy of the demo pack is
 * engine/pack-new.ts.)
 *
 * A pack is code: once installed and enabled it runs inside the swarm server,
 * with everything that process can reach. Nothing here decides whether a
 * source can be trusted — that is the person's decision, and the callers
 * (engine/pack-cli.ts, the server's /api/packs routes) say so. What this file
 * guarantees is narrower: the code of a pack is never run by staging,
 * installing or describing it (the declaration is read as text, the
 * typecheck compiles without running), nothing is enabled by an install, the
 * result is a real directory inside packs/ and never a link, and a source is
 * only ever what the caller passed in — there is no catalogue and nothing is
 * updated by itself.
 *
 * Node built-ins only. No import from the config or the module registry: this
 * has to work when an installed pack is broken, which is when someone needs
 * to remove one.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout this file is part of. */
export const CHECKOUT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** A pack's name: its directory under packs/, and the entry of config `packs`. (Also in scripts/gen-pack-registry.ts.) */
export const PACK_NAME = /^[a-z0-9][a-z0-9-]*$/;
const NAME_MAX = 64;
/** Never copied from a local folder: its history, its dependencies, editor litter. */
export const NOT_COPIED = new Set([".git", "node_modules", ".DS_Store"]);

export const validPackName = (name: unknown): name is string => typeof name === "string" && name.length <= NAME_MAX && PACK_NAME.test(name);

// ---------------------------------------------------------------------------
// What a pack brings — read from its files, never by running them
// ---------------------------------------------------------------------------

export interface PackModuleSummary {
  id: string;
  title: string;
  description: string;
  configPath?: string;
  agents: string[];
  commands: string[];
  tabs: string[];
  /** Sections it adds to a tab, as "<tab>/<section>". */
  sections: string[];
  /** It has server code (routes, jobs). */
  server: boolean;
  /** It runs a process of its own. */
  process: boolean;
}

export interface PackContents {
  /** The name pack.ts declares; undefined when it could not be read. */
  declaredName?: string;
  /** From pack.json. */
  description: string;
  modules: PackModuleSummary[];
  /** agents/*.md */
  agents: string[];
  /** commands/*.md */
  commands: string[];
  /** connector-presets/*.json */
  connectorPresets: string[];
  /** fragments/<agent>/<section>.md: text it adds to the prompt of an agent it does not own. */
  fragments: Array<{ agent: string; sections: string[] }>;
  /** Agents pack.json gives more capabilities or abilities. */
  agentExtras: string[];
  environmentProviders: string[];
  /** How many code files it has, by where they run. */
  code: { engine: number; server: number; client: number; tests: number };
  /** pack.json says `"template": true`: the pack `pack new` copies (engine/pack-new.ts). */
  template?: true;
}

/**
 * The object literal of a pack.ts, as far as it is written out: strings,
 * arrays and objects are read, everything else (a constant, a call, a regular
 * expression, a number) is `undefined`. Throws when the text is not shaped
 * like one. The file is not run.
 */
export function readDeclaration(text: string): Record<string, unknown> {
  let i = 0;
  const fail = (what: string): never => {
    throw new Error(`${what} (at character ${i})`);
  };
  const skip = (): void => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text.startsWith("//", i)) {
        const nl = text.indexOf("\n", i);
        i = nl < 0 ? text.length : nl + 1;
      } else if (text.startsWith("/*", i)) {
        const end = text.indexOf("*/", i + 2);
        i = end < 0 ? text.length : end + 2;
      } else return;
    }
  };
  const string = (): string => {
    const quote = text[i++];
    let out = "";
    while (i < text.length && text[i] !== quote) {
      if (text[i] === "\\") {
        const c = text[++i];
        out += c === "n" ? "\n" : c === "t" ? "\t" : c;
        i++;
      } else out += text[i++];
    }
    if (i >= text.length) fail("a string does not end");
    i++;
    return out;
  };
  /** Skip an expression that is not a literal this reader takes: up to the `,` or closing bracket of the level it is on. */
  const other = (): undefined => {
    let depth = 0;
    while (i < text.length) {
      skip();
      const c = text[i];
      if (c === undefined) break;
      if (c === '"' || c === "'" || c === "`") {
        string();
        continue;
      }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") {
        if (depth === 0) return undefined;
        depth--;
      } else if (c === "," && depth === 0) return undefined;
      else if (c === "/" && /[=(,:[!&|?{};]\s*$/.test(text.slice(Math.max(0, i - 12), i))) {
        // A regular expression literal: to its closing slash, minding classes and escapes.
        i++;
        let cls = false;
        while (i < text.length && (text[i] !== "/" || cls)) {
          if (text[i] === "\\") i++;
          else if (text[i] === "[") cls = true;
          else if (text[i] === "]") cls = false;
          else if (text[i] === "\n") break;
          i++;
        }
      }
      i++;
    }
    return undefined;
  };
  const value = (): unknown => {
    skip();
    const c = text[i];
    let v: unknown;
    if (c === "{") v = object();
    else if (c === "[") v = array();
    else if (c === '"' || c === "'") v = string();
    else return other();
    skip();
    // `{…} as T` is still the literal; `"a" + b` or `[…].concat(x)` is not one.
    if (i < text.length && !",]})".includes(text[i])) {
      const cast = /^(?:as|satisfies)\s/.test(text.slice(i, i + 12));
      other();
      return cast ? v : undefined;
    }
    return v;
  };
  function array(): unknown[] {
    const out: unknown[] = [];
    i++;
    for (;;) {
      skip();
      if (i >= text.length) fail("a list does not end");
      if (text[i] === "]") {
        i++;
        return out;
      }
      if (text.startsWith("...", i)) other();
      else out.push(value());
      skip();
      if (text[i] === ",") i++;
      else if (text[i] !== "]") fail("expected , or ] in a list");
    }
  }
  function object(): Record<string, unknown> {
    const out: Record<string, unknown> = Object.create(null);
    i++;
    for (;;) {
      skip();
      if (i >= text.length) fail("an object does not end");
      if (text[i] === "}") {
        i++;
        return out;
      }
      if (text.startsWith("...", i)) {
        other();
      } else {
        let key: string;
        if (text[i] === '"' || text[i] === "'") key = string();
        else {
          const m = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 200));
          if (!m) return fail("expected a property name");
          key = m[0];
          i += key.length;
        }
        skip();
        if (text[i] === ":") {
          i++;
          out[key] = value();
        } else {
          // Shorthand (`{ name }`) or a method: not a literal.
          other();
          out[key] = undefined;
        }
      }
      skip();
      if (text[i] === ",") i++;
      else if (text[i] !== "}") fail("expected , or } in an object");
    }
  }
  const start = /:\s*PackDefinition\s*=\s*\{/.exec(text) ?? /export\s+default\s*\{/.exec(text);
  if (!start) throw new Error("no `const pack: PackDefinition = { … }` and no `export default { … }` in it");
  i = start.index + start[0].length - 1;
  return object();
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

function names(dir: string, ext: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(ext)).map((e) => e.name.slice(0, -ext.length)).sort();
  } catch {
    return [];
  }
}

function countCode(dir: string): number {
  let n = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (e.isDirectory()) n += NOT_COPIED.has(e.name) ? 0 : countCode(path.join(dir, e.name));
    else if (e.isFile() && /\.(ts|tsx|js|mjs|cjs|css)$/.test(e.name)) n++;
  }
  return n;
}

/** What the pack in `dir` brings, and what is wrong with its files. Reads; runs nothing. */
export function describePack(dir: string): { contents: PackContents; problems: string[] } {
  const problems: string[] = [];
  const contents: PackContents = {
    description: "",
    modules: [],
    agents: names(path.join(dir, "agents"), ".md"),
    commands: names(path.join(dir, "commands"), ".md"),
    connectorPresets: names(path.join(dir, "connector-presets"), ".json"),
    fragments: [],
    agentExtras: [],
    environmentProviders: [],
    code: { engine: countCode(path.join(dir, "engine")), server: countCode(path.join(dir, "server")), client: countCode(path.join(dir, "client")), tests: countCode(path.join(dir, "tests")) },
  };
  try {
    for (const e of fs.readdirSync(path.join(dir, "fragments"), { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const sections = names(path.join(dir, "fragments", e.name), ".md");
      if (sections.length) contents.fragments.push({ agent: e.name, sections });
    }
    contents.fragments.sort((a, b) => a.agent.localeCompare(b.agent));
  } catch {
    /* no fragments */
  }
  const manifestFile = path.join(dir, "pack.json");
  if (fs.existsSync(manifestFile)) {
    try {
      const manifest: unknown = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      if (!isObject(manifest)) problems.push("pack.json must be an object");
      else {
        contents.description = text(manifest.description);
        if (isObject(manifest.agents)) contents.agentExtras = Object.keys(manifest.agents).sort();
        if (manifest.template === true) contents.template = true;
      }
    } catch (err) {
      problems.push(`pack.json is not valid JSON (${(err as Error).message})`);
    }
  }
  const declaration = path.join(dir, "pack.ts");
  if (!fs.existsSync(declaration) || !fs.statSync(declaration).isFile()) {
    problems.push("it has no pack.ts: this is not a pack (a pack's declaration is the file pack.ts at its top)");
    return { contents, problems };
  }
  let decl: Record<string, unknown>;
  try {
    decl = readDeclaration(fs.readFileSync(declaration, "utf8"));
  } catch (err) {
    problems.push(`pack.ts could not be read: ${(err as Error).message}`);
    return { contents, problems };
  }
  if (typeof decl.name === "string") contents.declaredName = decl.name;
  if (!Array.isArray(decl.modules)) problems.push("pack.ts does not list its modules as a plain list (modules: [ … ])");
  for (const m of Array.isArray(decl.modules) ? decl.modules : []) {
    if (!isObject(m) || typeof m.id !== "string") {
      problems.push("pack.ts: a module without a plain id");
      continue;
    }
    contents.modules.push({
      id: m.id,
      title: text(m.title) || m.id,
      description: text(m.description),
      ...(isObject(m.config) && typeof m.config.path === "string" ? { configPath: m.config.path } : {}),
      agents: strings(m.agents),
      commands: strings(m.commands),
      tabs: (Array.isArray(m.tabs) ? m.tabs : []).filter(isObject).map((t) => text(t.label) || text(t.id)).filter(Boolean),
      sections: (Array.isArray(m.sections) ? m.sections : []).filter(isObject).map((s) => `${text(s.tab)}/${text(s.id)}`),
      server: typeof m.server === "string",
      process: isObject(m.process),
    });
  }
  contents.environmentProviders = (Array.isArray(decl.environmentProviders) ? decl.environmentProviders : []).filter(isObject).map((p) => text(p.id)).filter(Boolean);
  return { contents, problems };
}

/** What a pack brings, in lines for a terminal. */
export function contentsLines(c: PackContents): string[] {
  const out: string[] = [];
  const list = (label: string, items: string[]): void => {
    out.push(`  ${label}: ${items.length ? items.join(", ") : "none"}`);
  };
  list("modules", c.modules.map((m) => `${m.id} — ${m.title}${[m.server ? "server routes" : "", m.tabs.length ? `tab ${m.tabs.join(", ")}` : "", m.sections.length ? `section ${m.sections.join(", ")}` : "", m.process ? "a process of its own" : ""].filter(Boolean).map((x, n) => (n ? `, ${x}` : ` (${x}`)).join("")}${m.server || m.tabs.length || m.sections.length || m.process ? ")" : ""}`));
  list("agents", c.agents);
  list("commands", c.commands);
  list("connector presets", c.connectorPresets);
  list("prompt fragments for", c.fragments.map((f) => `${f.agent} (${f.sections.join(", ")})`));
  if (c.agentExtras.length) list("more capabilities for", c.agentExtras);
  if (c.environmentProviders.length) list("test-environment providers", c.environmentProviders);
  out.push(`  code: ${c.code.engine} engine, ${c.code.server} server, ${c.code.client} client, ${c.code.tests} test file(s)`);
  return out;
}

// ---------------------------------------------------------------------------
// Staging
// ---------------------------------------------------------------------------

export type SourceKind = "git" | "folder";

export interface StagedPack {
  /** What the person typed. */
  source: string;
  /** The same without credentials in a URL: what is shown and logged. */
  shownSource: string;
  kind: SourceKind;
  /** Where the fetched copy is (a directory of its own under the system's temporary directory). */
  dir: string;
  /** The name it would be installed under; "" when none could be settled. */
  name: string;
  contents: PackContents;
  /** Why it cannot be installed. Empty = it can. */
  problems: string[];
  /** Worth knowing, not in the way. */
  notes: string[];
}

export interface StageOptions {
  /** The checkout to install into (default: this one). */
  checkout?: string;
  /** Install under this name instead of the one the pack declares. */
  name?: string;
  /** Working directory a relative folder is resolved from (default: the process's). */
  cwd?: string;
  /** How long a clone may take (default 120 s). */
  timeoutMs?: number;
}

// https, ssh and file only: plain http and git:// carry code that anyone on the network path can replace.
const GIT_URL = /^(?:https|ssh|file):\/\//i;
const UNSAFE_GIT_URL = /^(?:http|git):\/\//i;
const SCP_URL = /^[\w.-]+@[\w.-]+:(?!\/\/)\S+$/;

/** Whether a source names a git repository by address (anything else is a path on this machine). */
export function isGitUrl(source: string): boolean {
  return GIT_URL.test(source) || SCP_URL.test(source);
}

/** A source as it may be shown and logged: the user and password of a URL are left out. */
export function shownSource(source: string): string {
  return source.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, "$1").slice(0, 300);
}

/** A bare repository, or the .git of one: cloned, not copied. */
function looksLikeGitDir(dir: string): boolean {
  return fs.existsSync(path.join(dir, "HEAD")) && fs.existsSync(path.join(dir, "objects")) && fs.existsSync(path.join(dir, "refs"));
}

/** Every symbolic link under `dir` (relative paths), .git left out. */
function linksIn(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const here = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) out.push(here);
    else if (e.isDirectory() && e.name !== ".git") out.push(...linksIn(dir, here));
  }
  return out;
}

function gitEnv(): NodeJS.ProcessEnv {
  // Never a prompt for a password: a source that needs one fails, with git's own message.
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true", SSH_ASKPASS: "true", GCM_INTERACTIVE: "never" };
}

/** `git clone --depth 1` of `source` into `dest` (which must not exist). Resolves with what went wrong, or "". */
function clone(source: string, dest: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    // `--` ends the options: a source is never read as one. No shell. Transports that run a command are off.
    const child = spawn("git", ["-c", "protocol.ext.allow=never", "clone", "--depth", "1", "--no-tags", "--quiet", "--", source, dest], { env: gitEnv(), stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    const timer = setTimeout(() => {
      err += `\nstopped after ${Math.round(timeoutMs / 1000)} s`;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve(`git could not be started: ${e.message}`);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? "" : shownSource(err.trim()) || `git clone ended with code ${code}`);
    });
  });
}

/** Remove what `stagePack` fetched. */
export function discardStaged(staged: Pick<StagedPack, "dir">): void {
  // The staging directory is `<tmp>/swarm-pack-XXXX/pack`: its parent is removed with it.
  const parent = path.dirname(staged.dir);
  if (path.basename(parent).startsWith("swarm-pack-")) fs.rmSync(parent, { recursive: true, force: true });
}

/** Where sources are fetched to before they are installed: the system's temporary directory, or SWARM_PACK_STAGING_DIR. */
export function stagingRoot(): string {
  return process.env.SWARM_PACK_STAGING_DIR?.trim() || os.tmpdir();
}

/**
 * Remove fetched copies nobody will come back for: a server that was stopped
 * while it held a preview leaves its copy in the temporary directory. Only
 * directories this module made (their name) and that are older than `olderThanMs`.
 */
export function sweepStaleStaging(olderThanMs: number, tmpdir: string = stagingRoot()): string[] {
  const removed: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(tmpdir);
  } catch {
    return removed;
  }
  for (const n of names) {
    if (!n.startsWith("swarm-pack-")) continue;
    const dir = path.join(tmpdir, n);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || Date.now() - st.mtimeMs < olderThanMs) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(n);
    } catch {
      // Not ours to remove, or already gone.
    }
  }
  return removed;
}

/**
 * Fetch a source into a temporary directory and look at it. Always returns
 * (the problems say what is in the way); the caller discards the result with
 * `discardStaged` or installs it with `installStaged`.
 */
export async function stagePack(source: string, opts: StageOptions = {}): Promise<StagedPack> {
  const checkout = opts.checkout ?? CHECKOUT;
  const typed = source.trim();
  const holder = fs.mkdtempSync(path.join(stagingRoot(), "swarm-pack-"));
  const dir = path.join(holder, "pack");
  const staged: StagedPack = { source: typed, shownSource: shownSource(typed), kind: "folder", dir, name: "", contents: describePack(dir).contents, problems: [], notes: [] };
  const done = (problem?: string): StagedPack => {
    if (problem) staged.problems.push(problem);
    return staged;
  };
  if (!typed) return done("no source given: a git URL or a local folder");
  if (typed.startsWith("-")) return done("a source cannot start with '-'");
  if (/[\0\n\r]/.test(typed)) return done("a source is one line");
  if (UNSAFE_GIT_URL.test(typed)) return done("a pack is fetched over https or ssh (or from a local folder): http:// and git:// can be altered on the way");

  let cloneFrom: string | null = null;
  if (isGitUrl(typed)) cloneFrom = typed;
  else {
    const folder = path.resolve(opts.cwd ?? process.cwd(), typed.replace(/^~(?=\/|$)/, os.homedir()));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(folder);
    } catch {
      return done(`${folder} does not exist (a source is a git URL — https://, ssh://, git@host:path, file:// — or a folder on this machine)`);
    }
    if (!stat.isDirectory()) return done(`${folder} is not a folder`);
    const real = fs.realpathSync(folder);
    if (!fs.existsSync(path.join(real, "pack.ts")) && looksLikeGitDir(real)) cloneFrom = real;
    else {
      const packs = path.join(fs.realpathSync(checkout), "packs");
      if (real === packs || real.startsWith(packs + path.sep)) return done(`${folder} is inside this checkout's packs/ already`);
      if (!fs.existsSync(path.join(real, "pack.ts"))) return done(`${folder} has no pack.ts: this is not a pack (a pack's declaration is the file pack.ts at its top)`);
      const links = linksIn(real);
      if (links.length) return done(`${folder} contains symbolic links (${links.slice(0, 5).join(", ")}${links.length > 5 ? ", …" : ""}): a pack is installed as real files only`);
      fs.cpSync(real, dir, { recursive: true, filter: (src) => !NOT_COPIED.has(path.basename(src)) });
    }
  }
  if (cloneFrom !== null) {
    staged.kind = "git";
    const failed = await clone(cloneFrom, dir, opts.timeoutMs ?? 120_000);
    if (failed) {
      fs.rmSync(dir, { recursive: true, force: true });
      return done(`git clone failed: ${failed}`);
    }
    const links = linksIn(dir);
    if (links.length) staged.problems.push(`the repository contains symbolic links (${links.slice(0, 5).join(", ")}${links.length > 5 ? ", …" : ""}): a pack is installed as real files only`);
  }

  const described = describePack(dir);
  staged.contents = described.contents;
  staged.problems.push(...described.problems);

  // The name: the one pack.ts declares. A pack's code and the registry both go by the directory name.
  const declared = described.contents.declaredName;
  const wanted = opts.name?.trim();
  if (wanted !== undefined && wanted !== "" && !validPackName(wanted)) staged.problems.push(`'${wanted}' is not a pack name: lower-case letters, digits and '-', starting with a letter or a digit`);
  else if (declared !== undefined && !validPackName(declared)) staged.problems.push(`pack.ts declares the name '${declared}', which is not a pack name: lower-case letters, digits and '-'`);
  else if (wanted && declared && wanted !== declared) staged.problems.push(`pack.ts declares the name '${declared}': a pack is installed under the name it declares, not as '${wanted}'`);
  else staged.name = wanted || declared || "";
  if (!staged.name && !staged.problems.length) staged.problems.push('pack.ts does not give the pack\'s name as a plain string (name: "<name>"): say which name it declares (--name)');
  else if (staged.name && declared === undefined && !described.problems.length) staged.notes.push(`the name pack.ts declares could not be read: it has to be '${staged.name}', or the pack will not load`);
  if (staged.name) {
    const target = path.join(checkout, "packs", staged.name);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) staged.problems.push(`a pack named '${staged.name}' is already installed (packs/${staged.name}) — remove it first to install it again`);
  }
  for (const m of staged.contents.modules) if (!/^[a-z][A-Za-z0-9]*$/.test(m.id)) staged.problems.push(`pack.ts: '${m.id}' is not a module id (a letter, then letters and digits)`);
  if (staged.kind === "git") staged.notes.push("cloned with its .git: update it later with git, in packs/<name>");
  if (staged.contents.code.server || staged.contents.code.engine) staged.notes.push("it has code that runs inside the swarm server once the pack is enabled");
  return staged;
}

// ---------------------------------------------------------------------------
// Installing, removing, the registry
// ---------------------------------------------------------------------------

const tsx = (checkout: string): string => path.join(checkout, "node_modules", "tsx", "dist", "cli.mjs");

/** Rewrite packs/index.ts of the checkout from its pack directories. Returns what went wrong, or "". */
export function writeRegistry(checkout: string = CHECKOUT): string {
  const r = spawnSync(process.execPath, [tsx(checkout), path.join(checkout, "scripts", "gen-pack-registry.ts"), "--quiet"], { cwd: checkout, encoding: "utf8" });
  return r.status === 0 ? "" : (r.stderr || r.stdout || `the registry script ended with code ${r.status}`).trim();
}

export interface InstallResult {
  ok: boolean;
  name: string;
  /** Path of the installed pack, from the checkout root. */
  path: string;
  problems: string[];
}

/** Put a staged pack at packs/<name>. The staging directory is gone afterwards, whether it worked or not. */
export function installStaged(staged: StagedPack, checkout: string = CHECKOUT): InstallResult {
  const rel = path.join("packs", staged.name);
  const result: InstallResult = { ok: false, name: staged.name, path: rel, problems: [...staged.problems] };
  try {
    if (result.problems.length) return result;
    if (!validPackName(staged.name)) {
      result.problems.push(`'${staged.name}' is not a pack name`);
      return result;
    }
    const packs = path.join(checkout, "packs");
    fs.mkdirSync(packs, { recursive: true });
    const target = path.join(packs, staged.name);
    // Checked again: the staging may be minutes old.
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      result.problems.push(`a pack named '${staged.name}' is already installed (${rel})`);
      return result;
    }
    // Copied beside the target and renamed into place, so a half-copied pack is never under its name.
    const partial = path.join(packs, `.${staged.name}.installing-${process.pid}`);
    fs.rmSync(partial, { recursive: true, force: true });
    try {
      fs.cpSync(staged.dir, partial, { recursive: true, verbatimSymlinks: true });
      fs.renameSync(partial, target);
    } catch (err) {
      fs.rmSync(partial, { recursive: true, force: true });
      result.problems.push(`copying to ${rel} failed: ${(err as Error).message}`);
      return result;
    }
    // The result is a real directory inside packs/, never a link to somewhere else.
    const st = fs.lstatSync(target);
    if (!st.isDirectory() || st.isSymbolicLink() || path.dirname(fs.realpathSync(target)) !== fs.realpathSync(packs)) {
      fs.rmSync(target, { recursive: true, force: true });
      result.problems.push(`${rel} did not end up a real directory — nothing was installed`);
      return result;
    }
    const registry = writeRegistry(checkout);
    if (registry) result.problems.push(`${rel} is in place, but packs/index.ts could not be rewritten: ${registry}`);
    result.ok = true;
    return result;
  } finally {
    discardStaged(staged);
  }
}

export interface TypecheckResult {
  ok: boolean;
  /** The compiler's lines about the pack's own files. */
  problems: string[];
  /** Errors in files that are not the pack's (the core did not compile before, or the pack broke something it adds to). */
  elsewhere: number;
  /** Which projects were compiled. */
  projects: string[];
}

/**
 * Compile the installed pack against the core: the engine project (pack.ts,
 * engine/), the server's (server/), the client's (client/) and the tests'.
 * Compiling runs nothing of the pack. A project whose compiler is not
 * installed is left out.
 */
export async function typecheckPack(name: string, checkout: string = CHECKOUT): Promise<TypecheckResult> {
  const tsc = path.join(checkout, "node_modules", "typescript", "bin", "tsc");
  const out: TypecheckResult = { ok: true, problems: [], elsewhere: 0, projects: [] };
  if (!fs.existsSync(tsc)) return { ...out, ok: false, problems: ["the TypeScript compiler is not installed (npm install) — the pack was not checked"] };
  const dir = path.join(checkout, "packs", name);
  const projects: Array<[string, string, boolean]> = [
    [".", "engine", true],
    ["ui/server", "server", fs.existsSync(path.join(dir, "server"))],
    ["ui/client", "client", fs.existsSync(path.join(dir, "client"))],
    ["tests", "tests", fs.existsSync(path.join(dir, "tests"))],
  ];
  const run = (project: string): Promise<string> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [tsc, "--noEmit", "--pretty", "false", "-p", project], { cwd: checkout, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (d) => (text += d));
      child.stderr.on("data", (d) => (text += d));
      child.on("error", (e) => resolve(`error TS0: the compiler could not be started: ${e.message}`));
      child.on("close", () => resolve(text));
    });
  const wanted = projects.filter(([project, , has]) => has && fs.existsSync(path.join(checkout, project, "tsconfig.json")));
  out.projects = wanted.map(([, what]) => what);
  const seen = new Set<string>();
  for (const output of await Promise.all(wanted.map(([project]) => run(project)))) {
    for (const line of output.split("\n")) {
      if (!/error TS\d+/.test(line)) continue;
      // Paths are relative to the project's directory: ../../packs/<name>/… from ui/server.
      const mine = line.replace(/^(?:\.\.\/)+/, "");
      if (mine.startsWith(`packs/${name}/`)) {
        if (!seen.has(mine)) out.problems.push(mine);
        seen.add(mine);
      } else out.elsewhere++;
    }
  }
  out.ok = out.problems.length === 0 && out.elsewhere === 0;
  return out;
}

/**
 * The packs this repository itself tracks: the ones that ship with the swarm.
 * packs/ is ignored by git except for what the checkout's .gitignore lists
 * back in, one `!/packs/<name>/` line per pack — that list is read here, so
 * the answer is the same in a clone, in a copy without history and in a
 * download. Every other pack under packs/ was put there on this machine (and
 * in a copy of the tree made without its .gitignore, none is known to ship).
 */
export function shippedPackNames(checkout: string = CHECKOUT): string[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(checkout, ".gitignore"), "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^!\/packs\/([a-z0-9][a-z0-9-]*)\/\s*$/.exec(line);
    if (m) out.push(m[1]);
  }
  return out.sort();
}

/** Where a pack came from, in plain words. */
export const SHIPPED = "shipped with the swarm";
export const INSTALLED_HERE = "installed on this machine";
export const packOrigin = (p: { shipped: boolean }): string => (p.shipped ? SHIPPED : INSTALLED_HERE);

export interface InstalledPack {
  name: string;
  /** A symbolic link: not loaded. */
  linked: boolean;
  /** A git clone of its own (it has a .git): updated by the person, with git. */
  git: boolean;
  /** Tracked by this repository (`shippedPackNames`); false = someone installed, cloned or wrote it here. */
  shipped: boolean;
  /** `packOrigin`: "shipped with the swarm" or "installed on this machine". */
  origin: string;
  description: string;
  modules: string[];
  agents: string[];
  /** The pack `pack new` starts a new pack from. */
  template: boolean;
}

/** The packs of the checkout's packs/ directory — every directory there with a pack.ts, found by itself — and what is known of each without loading it. */
export function listInstalled(checkout: string = CHECKOUT): InstalledPack[] {
  const packs = path.join(checkout, "packs");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(packs, { withFileTypes: true });
  } catch {
    return [];
  }
  const shippedNames = shippedPackNames(checkout);
  return entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && PACK_NAME.test(e.name) && fs.existsSync(path.join(packs, e.name, "pack.ts")))
    .map((e) => {
      const dir = path.join(packs, e.name);
      const { contents } = describePack(dir);
      const shipped = !e.isSymbolicLink() && shippedNames.includes(e.name);
      return { name: e.name, linked: e.isSymbolicLink(), git: fs.existsSync(path.join(dir, ".git")), shipped, origin: packOrigin({ shipped }), description: contents.description, modules: contents.modules.map((m) => m.id), agents: contents.agents, template: contents.template === true };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The data directory's config files, read as plain JSON (the config loader is not used: see the header). */
function configLayers(dataRoot: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const f of ["config.json", "config.local.json"]) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dataRoot, ".swarm", f), "utf8"));
      if (isObject(parsed)) out.push(parsed);
    } catch {
      /* absent or unreadable: nothing is listed there */
    }
  }
  return out;
}

/** The data directory (it contains `.swarm/`), as the engine resolves it. */
export function dataRootOf(env: NodeJS.ProcessEnv = process.env): string {
  return env.SWARM_DATA_DIR?.trim() || env.SWARM_ROOT || process.cwd();
}

/** Whether the config of the data directory lists the pack in `packs`. */
export function packEnabledInConfig(name: string, dataRoot: string = dataRootOf()): boolean {
  // The local layer replaces the profile's list when it has one.
  const lists = configLayers(dataRoot).map((l) => l.packs).filter(Array.isArray);
  const list = lists.length ? lists[lists.length - 1] : [];
  return list.includes(name);
}

export interface RemoveResult {
  ok: boolean;
  name: string;
  problems: string[];
  /** It was still listed in the config (removed with force). */
  wasEnabled: boolean;
  /** It ships with the swarm: this repository tracks it, so git now shows its files as deleted. */
  wasShipped: boolean;
}

/** Delete packs/<name> and rewrite the registry. Refused while the config lists the pack, unless forced. */
export function removePack(name: string, opts: { checkout?: string; dataRoot?: string; force?: boolean } = {}): RemoveResult {
  const checkout = opts.checkout ?? CHECKOUT;
  const result: RemoveResult = { ok: false, name, problems: [], wasEnabled: false, wasShipped: false };
  if (!validPackName(name)) {
    result.problems.push(`'${name}' is not a pack name`);
    return result;
  }
  const target = path.join(checkout, "packs", name);
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!st || !(st.isDirectory() || st.isSymbolicLink())) {
    result.problems.push(`no pack named '${name}' is installed (packs/${name} does not exist)`);
    return result;
  }
  result.wasEnabled = packEnabledInConfig(name, opts.dataRoot ?? dataRootOf());
  result.wasShipped = !st.isSymbolicLink() && shippedPackNames(checkout).includes(name);
  if (result.wasEnabled && !opts.force) {
    result.problems.push(`the pack '${name}' is listed in "packs" of the config: take it out first (Settings → Modules → Packs), or remove it with --force`);
    return result;
  }
  try {
    // A link is taken away as a link: what it points at is not this checkout's to delete.
    if (st.isSymbolicLink()) fs.unlinkSync(target);
    else fs.rmSync(target, { recursive: true, force: true });
  } catch (err) {
    result.problems.push(`deleting packs/${name} failed: ${(err as Error).message}`);
    return result;
  }
  const registry = writeRegistry(checkout);
  if (registry) result.problems.push(`packs/${name} is deleted, but packs/index.ts could not be rewritten: ${registry}`);
  result.ok = true;
  return result;
}

/** What to do after an install, in words (the CLI prints it, the server sends it). */
export function nextSteps(name: string, contents: PackContents): string[] {
  const switches = contents.modules.map((m) => `modules.${m.id}.enabled`);
  return [
    `Nothing is enabled yet. Enable the pack: Settings → Modules → Packs, or add "${name}" to "packs" in .swarm/config.json${switches.length ? `, and switch on the modules you want (${switches.join(", ")})` : ""}.`,
    "Restart the swarm: pack code is loaded when the server starts. `npm start` also builds the client again, which a built deployment needs for the pack's screens.",
  ];
}
