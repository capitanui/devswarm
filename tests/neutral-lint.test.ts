/**
 * Lint of the tree: nothing of one company, one team, one person, one
 * machine, one tracker product or one code host is written into the core,
 * and nothing of a pack.
 *
 *   1. No forbidden literal (case-insensitive) in engine/, ui/server/,
 *      ui/client/src/, slack/, scripts/, agents/, commands/.
 *   2. `github.com` appears only in the code-host module (engine/codehost.ts):
 *      every other file gets hosts and addresses from it.
 *   3. What people and agents read — agents/, commands/, ui/client/src/,
 *      slack/ — names no tracker or code-host product, no command of one
 *      code host's CLI and no query in one host's search syntax: the label
 *      comes from the config, commands and queries from the code-host module
 *      (`{{cli:…}}`, `{{search:…}}`).
 *   4. Nothing of an installed pack is named in the core. The names are
 *      taken from the pack itself, so the rule follows what a pack brings:
 *      the pack's name; each module's id, title, config block, agents,
 *      commands, CLIs, server entry, tabs and sections (ids, labels, titles),
 *      passes and run names; the routes its server files register; the file
 *      names of its engine, server and client code; the CSS classes of its
 *      client styles; its connector presets and environment providers. The
 *      core learns about a pack from the registry (engine/modules.ts) only.
 *      (A clone has the demo pack, packs/hello-world, so the rule always has
 *      something to look for; tests/no-pack-build.test.ts runs this file in
 *      a copy whose packs folder is empty.)
 *
 *   5. What agents read — agents/, commands/ — and the client and Slack texts
 *      name no CI or observability product either: a prompt asks for
 *      `ci.runs.read` or `logs.query`, and which product answers is said in
 *      the connector's usage notes.
 *
 *   6. The whole committed tree — docs, scripts, tests, the demo pack, package
 *      and lock files included (tests/clone.ts lists it) — names no one who has
 *      committed to this repository, no private package registry, no home
 *      directory of a real machine, and none of the names in NAMES below:
 *      companies, teams, internal products and people that were once written
 *      into this code and must not come back. Those names are not spelled
 *      here either — the file would then carry them — but kept as digests;
 *      the tree is searched for every text that has one of them. Lock files
 *      resolve from the public registry only.
 *
 * Exempt, and only these:
 *   - a pack someone installs under packs/<name>/ is not part of the tree (it
 *     is its own repository, ignored by this one; company knowledge lives
 *     there). The demo pack that ships with the swarm IS part of the tree:
 *     like tests/, it is scanned by rule 6 — and it is what rule 4 looks for
 *     in the core;
 *   - engine/connector-presets/ — the data files that describe one product's
 *     MCP server each — may hold the addresses of products (the server's own
 *     address, its documentation): rule 2 and the product-address literal of
 *     rule 1 do not apply there. Every other rule does: a preset names no
 *     company, team, person or machine;
 *   - ALLOWED: a short list, one reason per entry.
 *
 * No directory is exempt from rule 6: not engine/migrations/, not the tests.
 *
 * Reads the checkout only; writes nothing. Run: npm test.
 *
 *   npx tsx tests/neutral-lint.test.ts --digest <name>   print the NAMES entry of a name
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

import { installedModules, installedPacks } from "../engine/modules.ts";
import { shippedPackNames } from "../engine/pack-install.ts";
import { EXAMPLE_PACK, hasGitHistory, treeFiles } from "./clone.ts";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

export const SCANNED_DIRS = ["engine", "ui/server", "ui/client/src", "slack", "scripts", "agents", "commands"];

const FORBIDDEN: Array<{ re: RegExp; what: string; address?: boolean }> = [
  { re: /linear\.app/i, what: "a tracker product's address", address: true },
  { re: /\/Users\//i, what: "an absolute path of one machine" },
];

/**
 * Rule 6: names that must not be in the tree, as digests. An entry is the
 * length of the name in lower case, a rolling hash of it (to find candidates
 * fast) and the start of its SHA-256 (to confirm one). `word`: the name counts
 * only when no letter or digit touches it (a short name that is also part of
 * ordinary words). Add one with `--digest <name>`; never write the name here.
 */
interface NameDigest {
  len: number;
  roll: number;
  sha: string;
  word?: boolean;
}
const NAMES: NameDigest[] = [
  { len: 9, roll: 599137465, sha: "6a0b0f2f0cf19c244ac76555d436127e" },
  { len: 6, roll: -745419893, sha: "ced78f58b161754a7121e379e0ec5510" },
  { len: 6, roll: 1924100521, sha: "bc355552385475af10d680933749beb7" },
  { len: 6, roll: -369738839, sha: "2dabc4141eb8619b131f0bf2183c8e50" },
  { len: 8, roll: -76268201, sha: "88d1a5e8630ed71f4e63af89d4a34afe" },
  { len: 15, roll: 846878901, sha: "7b94eb99678a24c45961a7178aac77eb" },
  { len: 16, roll: -1061111927, sha: "272a79a058e97ad66a9a586a72fdf29e" },
  { len: 15, roll: -1377037791, sha: "d98a161f998b78893ac9c3351a20500e" },
  { len: 16, roll: -1448451245, sha: "680ed3a0765fbe6476d0d21a5bd8ab46" },
  { len: 9, roll: 198574320, sha: "b0e814f4514a62a03ef5b4080fb3ffcf" },
  { len: 9, roll: 497761816, sha: "b1b6ebd1e5dd856044369f761e94a1f9" },
  { len: 11, roll: 1232853409, sha: "e5352de6f54ad281d2aa6a4fbfc3b762" },
  { len: 12, roll: 1143729615, sha: "f776a633d8a6af1cf6b1ba8ac217fef9" },
  { len: 8, roll: -257170329, sha: "daf93a2e982f4f4a738592e8b53675ba" },
  { len: 7, roll: -1001873572, sha: "e807bc053c4bb92c591e4edcedb92e55" },
  { len: 5, roll: 629289756, sha: "ab3b2c3d6646d1946ef0af8090931812", word: true },
  { len: 5, roll: -1235754102, sha: "17f59eec788556664dc6950bb1243540", word: true },
  { len: 5, roll: 60213850, sha: "12246ef4801bc0ca82cb07c2f0cddf15", word: true },
  { len: 5, roll: 1109161887, sha: "682b34d52f1c97c08cc387b2aacf9871", word: true },
];
const ROLL_BASE = 131;
const rollOf = (s: string): number => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, ROLL_BASE) + s.charCodeAt(i)) | 0;
  return h;
};
const shaOf = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 32);
export const digestOf = (name: string, word = false): NameDigest => {
  const n = name.toLowerCase();
  return { len: n.length, roll: rollOf(n), sha: shaOf(n), ...(word ? { word: true } : {}) };
};
if (process.argv.includes("--digest")) {
  const name = process.argv[process.argv.indexOf("--digest") + 1] ?? "";
  console.log(JSON.stringify(digestOf(name, process.argv.includes("--word"))).replace(/"(len|roll|sha|word)":/g, "$1: ").replace(/,/g, ", ").replace(/^\{/, "  { ").replace(/\}$/, " },"));
  process.exit(0);
}
const alnum = (code: number): boolean => (code >= 48 && code <= 57) || (code >= 97 && code <= 122);
/**
 * Where `text` has one of `names` (case-insensitive): the offsets. One pass
 * per name length with a rolling hash; a candidate is confirmed by its SHA-256.
 */
export function findNames(text: string, names: NameDigest[] = NAMES): number[] {
  const lower = text.toLowerCase();
  const hits: number[] = [];
  for (const len of new Set(names.map((n) => n.len))) {
    if (lower.length < len) continue;
    const ofLen = names.filter((n) => n.len === len);
    let top = 1; // ROLL_BASE^(len-1)
    for (let i = 1; i < len; i++) top = Math.imul(top, ROLL_BASE);
    let h = 0;
    for (let i = 0; i < len; i++) h = (Math.imul(h, ROLL_BASE) + lower.charCodeAt(i)) | 0;
    for (let at = 0; ; at++) {
      for (const n of ofLen) {
        if (n.roll !== h) continue;
        if (n.word && ((at > 0 && alnum(lower.charCodeAt(at - 1))) || (at + len < lower.length && alnum(lower.charCodeAt(at + len))))) continue;
        if (shaOf(lower.slice(at, at + len)) === n.sha) hits.push(at);
      }
      if (at + len >= lower.length) break;
      h = (Math.imul((h - Math.imul(lower.charCodeAt(at), top)) | 0, ROLL_BASE) + lower.charCodeAt(at + len)) | 0;
    }
  }
  return hits.sort((x, y) => x - y);
}

/** Rule 3: where it applies, and what it forbids (case-sensitive: "linear" is also an ordinary word). */
const PRODUCT_DIRS = ["agents/", "commands/", "ui/client/src/", "slack/"];
const PRODUCT_WORDS: Array<{ re: RegExp; what: string }> = [
  { re: /\b(?:GitHub|GitLab|Bitbucket)\b/, what: "a code-host product" },
  { re: /\b(?:Jira|Linear)\b/, what: "a tracker product" },
  { re: /`gh`|\bgh (?:pr|run|repo|api|issue)\b/, what: "a command of one code host's CLI" },
  { re: /\bis:(?:pr|open|closed)\b|review-requested:|\b(?:author|reviewed-by|org):[@<A-Za-z]/, what: "a query in one code host's search syntax" },
  { re: /\b(?:Jenkins|CircleCI|TeamCity|Buildkite)\b/, what: "a CI product" },
  { re: /\b(?:Splunk|Grafana|Loki|Prometheus|Kibana|OpenSearch|Elasticsearch|CloudWatch|Datadog|PromQL|LogQL)\b/, what: "an observability product" },
];
const CODE_HOST_LITERAL = /github\.com/i;
const CODE_HOST_MODULE = "engine/codehost.ts";

/** The preset data files: each describes one product's MCP server, so product addresses belong there. */
const PRESETS_DIR = "engine/connector-presets/";

/** Files excused from the scan, each with the reason. Keep it short. */
const ALLOWED: Record<string, string> = {
  "ui/server/package-lock.json": "generated lockfile: holds the funding addresses of its packages, which are on a code host (rule 6 checks where it resolves from)",
};

const SKIP_DIRS = new Set(["node_modules", "dist", ".vite"]);
const BINARY = /\.(png|jpe?g|gif|ico|woff2?|ttf|pdf|zip)$/i;

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...filesUnder(rel));
    } else if (e.isFile() && !BINARY.test(e.name) && e.name !== ".env") out.push(rel);
  }
  return out;
}

const files = SCANNED_DIRS.flatMap(filesUnder);
ok(files.length > 150, `the core tree is there (${files.length} files)`);

// The exemption lists name real files, and nothing is excused twice.
for (const f of Object.keys(ALLOWED)) ok(fs.existsSync(path.join(REPO, f)), `${f} exists (remove it from the exemption list when it moves)`);
ok(Object.keys(ALLOWED).length <= 3, "the allowlist stays short");
for (const [f, reason] of Object.entries(ALLOWED)) ok(reason.length > 20, `${f} has a reason`);

const excused = (f: string): boolean => f in ALLOWED;

/** Rule 4: what the installed packs and their modules are called, read from the packs themselves. */
const packModules = installedModules().filter((m) => m.pack);
const esc = (v: string): string => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A name as a whole token: not part of a longer identifier, file name or CSS class. */
const token = (v: string, flags = ""): RegExp => new RegExp(`(?<![\\w-])${esc(v)}(?![\\w-])`, flags);
/** A short ordinary word that is a name only as a string literal or a location hash. */
const quoted = (v: string): RegExp => new RegExp(`["'\`#]${esc(v)}["'\`]`);
const listDir = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

function packNames(): Array<{ re: RegExp; what: string }> {
  const out: Array<{ re: RegExp; what: string }> = [];
  const add = (re: RegExp, what: string) => void out.push({ re, what });
  for (const m of packModules) {
    const of = `of the pack module '${m.id}'`;
    add(token(m.id), `the id ${of}`);
    add(new RegExp(esc(m.title), "i"), `the title ${of}`);
    const block = m.config?.path.split(".").pop();
    if (block && block !== m.id) add(token(block, "i"), `the config block ${of}`);
    for (const a of m.agents ?? []) add(token(a), `an agent ${of}`);
    for (const c of m.commands ?? []) add(token(c), `a command ${of}`);
    for (const cli of Object.values(m.clis ?? {})) add(new RegExp(esc(path.basename(cli))), `a CLI ${of}`);
    if (m.server) add(new RegExp(`["'/]${esc(path.basename(m.server))}`), `the server entry ${of}`);
    for (const t of m.tabs ?? []) {
      add(quoted(t.id), `a tab id ${of}`);
      add(new RegExp(esc(t.label), "i"), `a tab label ${of}`);
    }
    for (const x of m.sections ?? []) {
      add(token(x.id, "i"), `a section id ${of}`);
      add(new RegExp(esc(x.label), "i"), `a section label ${of}`);
      add(new RegExp(esc(x.title), "i"), `a section title ${of}`);
    }
    for (const [name, pass] of Object.entries(m.passes ?? {})) {
      add(token(name), `a pass ${of}`);
      add(new RegExp(esc(pass.path)), `a route ${of}`);
    }
    for (const name of [...Object.keys(m.runs?.agentByPrefix ?? {}), ...Object.keys(m.runs?.agentByName ?? {})]) add(new RegExp(`(?<![\\w-])${esc(name)}`), `a run name ${of}`);
    for (const id of new Set([...Object.keys(m.runs?.actions ?? {}), ...Object.keys(m.runs?.budgetsUsd ?? {}), ...Object.keys(m.runs?.effort ?? {}), ...Object.values(m.runs?.agentByPrefix ?? {}), ...Object.values(m.runs?.agentByName ?? {})])) add(token(id), `a run agent ${of}`);
    for (const label of Object.values(m.runs?.actions ?? {})) add(new RegExp(esc(label)), `a run label ${of}`);
  }
  for (const pack of installedPacks()) {
    const dir = path.join(REPO, "packs", pack.name);
    const of = `of the pack '${pack.name}'`;
    add(new RegExp(esc(pack.name), "i"), `the name ${of}`);
    for (const p of pack.environmentProviders ?? []) {
      add(new RegExp(esc(p.id), "i"), `an environment provider ${of}`);
      add(new RegExp(esc(p.title), "i"), `an environment provider ${of}`);
    }
    for (const f of listDir(path.join(dir, "connector-presets"))) add(token(f.replace(/\.json$/, "")), `a connector preset ${of}`);
    for (const f of [...listDir(path.join(dir, "agents")), ...listDir(path.join(dir, "commands"))]) add(token(f.replace(/\.md$/, "")), `an agent or command ${of}`);
    // Routes: every address a server file of the pack names (a route it registers, or the base its routes are put under), up to its first parameter.
    for (const f of listDir(path.join(dir, "server"))) {
      const src = fs.readFileSync(path.join(dir, "server", f), "utf8");
      for (const m of src.matchAll(/["'`](\/api\/[A-Za-z0-9_\/:.-]+)/g)) add(new RegExp(`${esc(m[1].split("/:")[0].replace(/\/$/, ""))}(?![\\w-])`), `a route ${of}`);
    }
    // Code files: the name a core file would import or run it by.
    for (const sub of ["engine", "server", "client"]) {
      for (const f of listDir(path.join(dir, sub))) {
        const base = f.replace(/\.(tsx?|css)$/, "");
        if (base === "index" || fs.existsSync(path.join(REPO, sub === "engine" ? "engine" : sub === "server" ? "ui/server" : "ui/client/src", f))) continue; // a twin in the core is reported below
        add(new RegExp(`["'/]${esc(base)}(?:\\.(?:tsx?|js|css))?["']`), `a code file ${of}`);
      }
    }
    // Styles: a class the pack's client styles define is not defined or used in the core.
    for (const f of listDir(path.join(dir, "client")).filter((n) => n.endsWith(".css"))) {
      const css = fs.readFileSync(path.join(dir, "client", f), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      // The pack's own class is the first one of a selector; what follows may be a core class it restyles inside its own.
      for (const rule of css.matchAll(/([^{}@]+)\{/g)) for (const sel of rule[1].split(",")) {
        const first = /\.(-?[A-Za-z_][\w-]*)/.exec(sel)?.[1];
        if (first) add(token(first), `a CSS class ${of}`);
      }
    }
  }
  const seen = new Set<string>();
  return out.filter((n) => !seen.has(`${n.re.source}/${n.re.flags}`) && seen.add(`${n.re.source}/${n.re.flags}`));
}
const PACK_NAMES = packNames();
const problems: string[] = [];
const needed = new Set<string>();
for (const f of files) {
  const lines = fs.readFileSync(path.join(REPO, f), "utf8").split("\n");
  lines.forEach((line, i) => {
    for (const l of FORBIDDEN) {
      if (!l.re.test(line) || (l.address && f.startsWith(PRESETS_DIR))) continue;
      if (excused(f)) needed.add(f);
      else problems.push(`${f}:${i + 1}: ${l.what} (${l.re.source})`);
    }
    if (PRODUCT_DIRS.some((d) => f.startsWith(d))) {
      for (const w of PRODUCT_WORDS) if (w.re.test(line)) problems.push(`${f}:${i + 1}: ${w.what} (${w.re.source})`);
    }
    // In an allowlisted file a line is excused for the literal it is allowlisted for, and for nothing else.
    const excusedLine = excused(f) && FORBIDDEN.some((l) => l.re.test(line));
    if (!excusedLine) for (const n of PACK_NAMES) if (n.re.test(line)) problems.push(`${f}:${i + 1}: ${n.what} (${n.re.source}) — what a pack brings is reached through the registry, not by name`);
    if (CODE_HOST_LITERAL.test(line) && f !== CODE_HOST_MODULE && !f.startsWith(PRESETS_DIR)) {
      if (excused(f)) needed.add(f);
      else problems.push(`${f}:${i + 1}: a code host's address outside ${CODE_HOST_MODULE}`);
    }
  });
}
checks++;
assert.deepStrictEqual(problems, [], `core code names one company, team, machine or product:\n${problems.join("\n")}`);

// The rules catch what they are there to catch.
{
  const hit = (line: string): string[] => [...FORBIDDEN, ...PRODUCT_WORDS].filter((l) => l.re.test(line)).map((l) => l.what);
  ok(hit("Press Refresh to check GitHub again.").includes("a code-host product"), "a code-host product name is caught");
  ok(hit("Jira (legacy)").includes("a tracker product") && hit("a linear scan").length === 0, "a tracker product name is caught, the ordinary word is not");
  ok(hit("read `gh run view 1 --log-failed`").length === 1 && hit("the `gh` CLI").length === 1 && hit("high priority").length === 0, "a command of one host's CLI is caught");
  ok(hit("`is:open is:pr user-review-requested:@me`").length === 1 && hit('query: "<PREFIX>- org:<org>"').length === 1 && hit("the author: someone").length === 0, "a query in one host's syntax is caught");
  ok(hit("https://linear.app/acme").length === 1 && hit("cd /Users/someone/work").length === 1, "the literals of rule 1 are caught");
  ok(hit("read the Jenkins console log").includes("a CI product") && hit("query Loki with LogQL").includes("an observability product") && hit("read the build's log with ci.logs.read").length === 0, "a CI or observability product name is caught, the capability is not");
  // The presets may name product addresses, and nothing else that is forbidden.
  const presetFiles = files.filter((f) => f.startsWith(PRESETS_DIR));
  ok(presetFiles.length >= 12 && presetFiles.every((f) => f.endsWith(".json")), `the preset data files are scanned (${presetFiles.length})`);
  ok(presetFiles.some((f) => CODE_HOST_LITERAL.test(fs.readFileSync(path.join(REPO, f), "utf8"))), "… and the address exemption is in use");
}

// An allowlist entry that no longer needs excusing is removed, so the list cannot grow stale.
for (const f of Object.keys(ALLOWED)) ok(needed.has(f), `${f} still needs its allowlist entry`);

// --- Rule 6: the whole committed tree -------------------------------------------------
{
  /** Placeholder names a made-up home directory may have in an example or a fixture. */
  const PLACEHOLDER_HOME = /^(someone|somebody|x|me|you|name|user|dev|octo|ada|runner|<[^>]*>|\$\{?[A-Za-z_]+\}?|\.\.\.|…)$/i;
  const homes = (line: string): string[] => [...line.matchAll(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([^\s\/\\"'`,;:)\]}]*)/g)].map((m) => m[1]).filter((name) => name && !PLACEHOLDER_HOME.test(name));
  /** Applies everywhere in the tree. */
  const EVERYWHERE: Array<{ what: string; hit: (line: string) => boolean }> = [
    { what: "a private package registry", hit: (l) => /jfrog|artifactory|\bnexus\b[^\n]*\/repository\//i.test(l) },
    { what: "a home directory of a real machine", hit: (l) => homes(l).length > 0 },
  ];
  // Everything a clone has: no directory is left out. Of packs/ that is the README and the demo pack that ships with
  // the swarm — scanned like the rest — and no pack that was installed here (those are ignored by git).
  const shipped = shippedPackNames(REPO);
  // A pack whose pack.json says `"private": true` belongs to one organisation: a branch kept for that organisation
  // may track it (its own line in .gitignore), and what is in it is that organisation's business, not this rule's.
  // The tree that is published tracks none: there the list below is the demo pack alone.
  const privatePacks = shipped.filter((name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(REPO, "packs", name, "pack.json"), "utf8")).private === true;
    } catch {
      return false;
    }
  });
  if (privatePacks.length) console.log(`neutral-lint: this tree carries private packs (${privatePacks.join(", ")}) — it is NOT the tree to publish; they are left out of the scan`);
  const tree = treeFiles(REPO).filter((f) => !BINARY.test(f) && !privatePacks.some((name) => f.startsWith(`packs/${name}/`)));
  const packFiles = tree.filter((f) => f.startsWith("packs/") && f !== "packs/README.md");
  ok(packFiles.every((f) => shipped.includes(f.split("/")[1])) && tree.some((f) => f.startsWith("engine/migrations/")) && !tree.some((f) => f.startsWith("examples/")), "of packs/ the tree has only what ships with the swarm, and that and the migrations are scanned like the rest");
  // With history (a clone): exactly the demo pack, whole. (A copy made without packs has none, and nothing to scan there.)
  if (hasGitHistory(REPO)) {
    same(shipped.filter((name) => !privatePacks.includes(name)), [EXAMPLE_PACK], "one pack ships with the swarm: the demo pack (a private pack is tracked only on an organisation's own branch, and says so in its pack.json)");
    ok(["pack.ts", "pack.json", "README.md", "agents/greeter.md", "engine/greeting.ts", "server/greeting.ts", "client/GreetingTab.tsx", "tests/greeting.test.ts"].every((f) => packFiles.includes(`packs/${EXAMPLE_PACK}/${f}`)), "… and every file of it is in the scanned tree");
  }
  /** This file holds the rules and their samples. */
  const SELF = "tests/neutral-lint.test.ts";
  // A copy made for another test (tests/no-pack-build.test.ts) has no history and only the directories that test needs: there the rule runs on what is there.
  const whole = hasGitHistory(REPO);
  ok(!whole || tree.length > files.length && ["README.md", "package-lock.json", "ui/client/package-lock.json", "docs/ARCHITECTURE.md", "scripts/start.sh", ".gitignore", "tests/e2e.test.ts"].every((f) => tree.includes(f)), `the committed tree is scanned whole (${tree.length} files)`);
  const treeProblems: string[] = [];
  for (const f of tree) {
    let text = fs.readFileSync(path.join(REPO, f), "utf8");
    // The one place a private pack is named outside its own directory: the line of .gitignore that tracks it.
    if (f === ".gitignore") text = text.split("\n").map((line) => (privatePacks.some((name) => line === `!/packs/${name}/`) ? "" : line)).join("\n");
    // The names kept as digests: anywhere in the file, in its path too. (The text found is not printed: the report would carry it.)
    for (const at of findNames(text)) treeProblems.push(`${f}:${text.slice(0, at).split("\n").length}: a name that must not be in this tree (column ${at - text.lastIndexOf("\n", at - 1)})`);
    if (findNames(f).length) treeProblems.push(`${f}: a name that must not be in this tree, in the file's path`);
    text.split("\n").forEach((line, i) => {
      for (const r of EVERYWHERE) {
        if (!r.hit(line)) continue;
        if (f === SELF && /registry|home directory/.test(r.what)) continue; // the samples of those two rules, below
        treeProblems.push(`${f}:${i + 1}: ${r.what}`);
      }
    });
  }
  checks++;
  assert.deepStrictEqual(treeProblems, [], `the committed tree names a person, a private registry, a real home directory or a company:\n${treeProblems.join("\n")}`);
  // The same search over what this checkout would commit next: the names of branches and tags travel with a push.
  if (whole) {
    const refs = spawnSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/tags"], { cwd: REPO, encoding: "utf8" }).stdout;
    ok(findNames(refs).length === 0, "no branch or tag is named after one of them");
  }

  // The digest search catches what it is there to catch (shown with a made-up name: the real ones are not spelled).
  {
    const made = [digestOf("Acme-Rocket"), digestOf("zork", true)];
    const where = (t: string) => findNames(t, made);
    same(where("import x from './acme-rocket/pack.js'; const ACME-ROCKET_URL = 1; acmeRocket"), [17, 45], "a name is found anywhere, whatever its case");
    same([where("zork"), where("a zork."), where("ZORK_HOME"), where("zorkmid"), where("bezork"), where("zork2")], [[0], [2], [0], [], [], []], "a short name counts only as a word of its own");
    same([where(""), where("acme"), where("acme-rockeT")], [[], [], [0]], "… and the edges of a text are handled");
    ok(NAMES.length >= 15 && NAMES.every((n) => n.len >= 5 && /^[0-9a-f]{32}$/.test(n.sha) && Number.isInteger(n.roll)), `the names looked for are there (${NAMES.length}), each as a digest`);
    ok(!NAMES.some((n) => where("x").length) && findNames(fs.readFileSync(fileURLToPath(import.meta.url), "utf8")).length === 0, "… and this file does not spell one");
  }

  // Lock files: every package resolves from the public registry, by a tarball address of its usual form, with its integrity hash.
  const locks = tree.filter((f) => /(^|\/)package-lock\.json$/.test(f));
  if (whole) same(locks.sort(), ["package-lock.json", "ui/client/package-lock.json", "ui/server/package-lock.json"], "the three lock files are in the tree");
  for (const f of locks) {
    const lock = JSON.parse(fs.readFileSync(path.join(REPO, f), "utf8")) as { packages: Record<string, { resolved?: string; integrity?: string; link?: boolean }> };
    const entries = Object.entries(lock.packages).filter(([name, p]) => name && !p.link);
    const bad = entries.filter(([name, p]) => {
      const pkg = name.slice(name.lastIndexOf("node_modules/") + "node_modules/".length);
      const file = pkg.split("/").pop()!;
      return !p.resolved || !p.integrity || !/^sha(512|1)-/.test(p.integrity) || !p.resolved.startsWith(`https://registry.npmjs.org/${pkg}/-/${file}-`) || !p.resolved.endsWith(".tgz");
    });
    ok(entries.length > 10 && bad.length === 0, `${f}: all ${entries.length} packages resolve from the public registry with an integrity hash${bad.length ? ` (not: ${bad.slice(0, 5).map(([n]) => n).join(", ")})` : ""}`);
  }
  // No registry override travels with the tree either.
  ok(!tree.some((f) => /(^|\/)\.npmrc$/.test(f)), "no .npmrc is committed");

  // The rule catches what it is there to catch.
  ok(homes("cd /Users/someone/work && ls /home/dev/x").length === 0 && homes("cwd = /Users/jdoe/work/repo").join() === "jdoe" && homes("C:\\Users\\jdoe\\x").join() === "jdoe", "a made-up home is allowed, a real one is caught");
  const registry = EVERYWHERE.find((r) => /registry/.test(r.what))!;
  ok(registry.hit('"resolved": "https://acme.jfrog.io/acme/api/npm/npm/x/-/x-1.0.0.tgz"') && !registry.hit('"resolved": "https://registry.npmjs.org/x/-/x-1.0.0.tgz"'), "a private registry address is caught");
}

// The code-host module is where the host is named.
ok(CODE_HOST_LITERAL.test(fs.readFileSync(path.join(REPO, CODE_HOST_MODULE), "utf8")), `${CODE_HOST_MODULE} is the one place that names the code host's address`);

// Rule 4 has something to look for where a pack is installed, and catches it.
if (packModules.length) {
  const sample = packModules[0];
  const caught = (line: string): boolean => PACK_NAMES.some((n) => n.re.test(line));
  ok(caught(`if (bootModule("${sample.id}")) register();`), "a pack module named in core code is caught");
  ok(caught(`<h2>${sample.title}</h2>`), "… its title");
  for (const a of sample.agents ?? []) ok(caught(`spawnJob("x", prompt, { agent: "${a}" })`), `… its agent ${a}`);
  for (const c of sample.commands ?? []) ok(caught(`Run /${c} to refresh.`), `… its command ${c}`);
  for (const m of packModules) {
    for (const t of m.tabs ?? []) ok(caught(`if (tab === "${t.id}") show();`) && caught(`title: "${t.label}"`), `… the tab ${t.id} of ${m.id}, by id and by label`);
    for (const x of m.sections ?? []) ok(caught(`section === "${x.id}"`) && caught(`<span>${x.label}</span>`), `… the section ${x.id} of ${m.id}`);
    for (const pass of Object.values(m.passes ?? {})) ok(caught(`fetch("${pass.path}")`), `… the route ${pass.path}`);
  }
  const routes = PACK_NAMES.filter((n) => /^a route /.test(n.what)).length;
  const classes = PACK_NAMES.filter((n) => /^a CSS class /.test(n.what)).length;
  ok(routes >= packModules.length, `the routes of the packs' server files are in the rule (${routes})`);
  ok(classes === 0 || caught(`.${PACK_NAMES.find((n) => /^a CSS class /.test(n.what))!.re.source.replace(/^\(\?<!\[\\w-\]\)|\(\?!\[\\w-\]\)$/g, "").replace(/\\/g, "")} { color: red; }`), `a class of a pack's client styles defined in the core is caught (${classes} classes)`);
  ok(!caught("for (const m of installedModules()) register(m);") && !caught('import { lazy } from "react";') && !caught("const dir = path.join(root, \"packs\");"), "… the registry and ordinary code are not");
  // A pack's client styles are in the pack, not in the core's style sheets.
  for (const pack of installedPacks()) {
    const client = path.join(REPO, "packs", pack.name, "client");
    if (!fs.existsSync(client) || !fs.readdirSync(client).some((n) => /\.tsx$/.test(n) && n !== "index.tsx")) continue;
    const used = fs.readdirSync(client).filter((n) => n.endsWith(".tsx")).some((n) => /className=/.test(fs.readFileSync(path.join(client, n), "utf8")));
    ok(!used || classes > 0, `packs/${pack.name}/client has its own style sheet for the classes of its own views`);
  }
}

// Nothing of a pack's code is left in the core tree: the directories a pack keeps its code in exist only under packs/.
for (const pack of fs.existsSync(path.join(REPO, "packs")) ? fs.readdirSync(path.join(REPO, "packs")) : []) {
  const dir = path.join(REPO, "packs", pack);
  if (!fs.statSync(dir).isDirectory()) continue;
  for (const sub of ["engine", "server", "client"]) {
    if (!fs.existsSync(path.join(dir, sub))) continue;
    for (const name of fs.readdirSync(path.join(dir, sub))) {
      const twins = [`engine/${name}`, `ui/server/${name}`, `ui/client/src/${name}`, `ui/client/src/components/${name}`].filter((t) => fs.existsSync(path.join(REPO, t)));
      ok(twins.length === 0 || name === "index.tsx", `packs/${pack}/${sub}/${name} has no copy left in the core (${twins.join(", ")})`);
    }
  }
}

console.log(`neutral-lint: ok — ${files.length} files, ${checks} checks; ${packModules.length} pack module(s) checked for by name; ${Object.keys(ALLOWED).length} allowlisted, no file waiting to move`);
