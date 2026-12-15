/**
 * The packs folder: what git tracks of it, and starting a pack of your own
 * from a copy of the demo pack (`npx tsx engine/cli.ts pack new <name>`,
 * engine/pack-new.ts).
 *
 *   1. the names a new pack gets, and the one pass that writes them — on a
 *      made-up template with two modules, a command and a file that is not
 *      text, in a directory of the test's own;
 *   2. in a fresh clone of this checkout, made a git repository of its own
 *      (no remote): the demo pack is tracked and the checkout is clean; a
 *      pack dropped into packs/foo, the pack `pack new` creates, the
 *      generated registry — none of them shows in `git status`; one more
 *      `!/packs/<name>/` line in .gitignore is all it takes to track one;
 *   3. `pack new acme-reports` there: the copy is found by itself and not
 *      enabled, compiles against the core (engine, server, client, tests),
 *      its test passes beside the demo's, every name in it is the new one,
 *      the demo pack is untouched, and both can be enabled together;
 *   4. what is refused: a name that is not one, a name that exists, a name
 *      whose module, config block or agent is taken, a name under which the
 *      copy does not compile (nothing is left behind).
 *
 * The working tree is not touched. In a copy made without packs
 * (tests/no-pack-build.test.ts) there is no demo pack to copy: part 1 runs,
 * and the test says so. Run: npm test.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describePack, listInstalled, shippedPackNames } from "../engine/pack-install.ts";
import { NEW_PACK_NAME, createPack, nameForms, planNewPack, templatePacks, wordsOf } from "../engine/pack-new.ts";
import { EXAMPLE_PACK, demoPackHere, freshClone, packDirs } from "./clone.ts";
import { dataDir, withoutDataDir } from "./data-dir.ts";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pack-new-test-")));
let checks = 0;
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}
const write = (file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const read = (file: string): string => fs.readFileSync(file, "utf8");
function filesOf(dir: string, rel = ""): string[] {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesOf(dir, rel ? `${rel}/${e.name}` : e.name) : [rel ? `${rel}/${e.name}` : e.name])).sort();
}

// ---------------------------------------------------------------------------
// 1. The names, and the pass that writes them
// ---------------------------------------------------------------------------
{
  same(nameForms(["acme", "reports"]), { camel: "acmeReports", pascal: "AcmeReports", title: "Acme Reports", kebab: "acme-reports", snake: "acme_reports", upper: "ACME_REPORTS" }, "the spellings of a name of two words");
  same(nameForms(["acme"]), { camel: "acme", pascal: "Acme", title: "Acme", kebab: "acme", snake: "acme", upper: "ACME" }, "… and of one");
  same([wordsOf("stockCount"), wordsOf("stock-count"), wordsOf("stock"), wordsOf("a1B2")], [["stock", "count"], ["stock", "count"], ["stock"], ["a1", "b2"]], "the words of an id");
  same(["acme", "acme-reports", "a1-b2", "Acme", "2x", "a--b", "a-", "-a", "a_b", "a b", ""].map((n) => NEW_PACK_NAME.test(n)), [true, true, true, false, false, false, false, false, false, false, false], "a name for a new pack: lower-case words joined by single dashes, starting with a letter");

  // A made-up checkout: a template with two modules (one id of one word, one of two), a command, and a binary file.
  const checkout = path.join(tmp, "made-up");
  const tpl = path.join(checkout, "packs", "starter");
  write(path.join(checkout, ".gitignore"), "/packs/*\n!/packs/README.md\n!/packs/starter/\n");
  write(path.join(checkout, "agents", "core-agent.md"), "---\nid: core-agent\n---\n");
  write(path.join(tpl, "pack.json"), JSON.stringify({ description: "The starter.", template: true, agents: { "core-agent": { abilities: ["read"] } } }));
  write(
    path.join(tpl, "pack.ts"),
    [
      'import type { PackDefinition } from "../../engine/modules.js";',
      "const pack: PackDefinition = {",
      '  name: "starter",',
      "  modules: [",
      '    { id: "stock", title: "Stock", description: "Counts.", config: { path: "stock", schema: { t: "object", fields: {} } }, agents: ["counter", "stock-auditor"], commands: ["swarm-stock"], clis: { stock: "packs/starter/engine/stock-cli.ts" }, server: "packs/starter/server/stock.ts", runs: { actions: { counter: "Count Stock" } } },',
      '    { id: "priceList", title: "Price list", description: "Prices.", agents: [] },',
      "  ],",
      "};",
      "export default pack;",
      "",
    ].join("\n"),
  );
  write(path.join(tpl, "agents", "counter.md"), "---\nid: counter\njob: stock.count\n---\nYou are the counter. Print the stock, then stop. (`modules.stock.enabled`)\n");
  write(path.join(tpl, "agents", "stock-auditor.md"), "---\nid: stock-auditor\n---\nStage `stock_audit`.\n");
  write(path.join(tpl, "commands", "swarm-stock.md"), "Run the counter.\n");
  write(path.join(tpl, "engine", "stock-cli.ts"), 'import { STOCK_MAX, countStock, type StockConfig } from "./stock.js";\nexport const priceList = "/api/price-list";\nexport const PRICE_LIST = 1;\n// PriceListTab, price_list, Price list\nfetch("/api/stock");\n');
  write(path.join(tpl, "engine", "stock.ts"), "export const STOCK_MAX = 1;\n");
  write(path.join(tpl, "client", "StockTab.tsx"), 'import "./stock.css";\n');
  write(path.join(tpl, "client", "stock.css"), ".stock-row { }\n");
  write(path.join(tpl, "client", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x73, 0x74, 0x6f, 0x63, 0x6b]));
  write(path.join(tpl, "node_modules", "x", "index.js"), "stock");
  same([templatePacks(checkout), shippedPackNames(checkout), listInstalled(checkout).map((p) => [p.name, p.origin, p.template])], [["starter"], ["starter"], [["starter", "shipped with the swarm", true]]], "the template is the pack whose pack.json says so; what ships is what .gitignore lists back in");

  const plan = planNewPack("acme-shop", { checkout });
  same(plan.problems, [], "a free name: nothing in the way");
  same(
    plan.renames.map((r) => `${r.what}: ${r.from} → ${r.to}`),
    ["pack: starter → acme-shop", "module: stock → acmeShopStock", "config block: stock → acmeShopStock", "title: Stock → Acme Shop Stock", "module: priceList → acmeShopPriceList", "title: Price list → Acme Shop Price List", "agent: counter → acme-shop-counter", "agent: stock-auditor → acme-shop-stock-auditor", "command: swarm-stock → swarm-acme-shop-stock"],
    "a template with several modules: each id is the name and the old id; an agent named after a module follows it, any other gets the name in front",
  );
  const made = createPack(plan, checkout);
  same([made.ok, made.problems, made.path], [true, [], path.join("packs", "acme-shop")], "the pack is written");
  const out = path.join(checkout, "packs", "acme-shop");
  same(
    filesOf(out),
    ["README.md", "agents/acme-shop-counter.md", "agents/acme-shop-stock-auditor.md", "client/AcmeShopStockTab.tsx", "client/acme-shop-stock.css", "client/logo.png", "commands/swarm-acme-shop-stock.md", "engine/acme-shop-stock-cli.ts", "engine/acme-shop-stock.ts", "pack.json", "pack.ts"],
    "its files are named after the new module; node_modules is not copied",
  );
  same(made.files, filesOf(out), "… and the result lists them");
  const decl = describePack(out);
  same(
    [decl.problems, decl.contents.declaredName, decl.contents.modules.map((m) => [m.id, m.title, m.configPath ?? null, m.agents, m.commands]), decl.contents.template ?? false, decl.contents.agentExtras],
    [[], "acme-shop", [["acmeShopStock", "Acme Shop Stock", "acmeShopStock", ["acme-shop-counter", "acme-shop-stock-auditor"], ["swarm-acme-shop-stock"]], ["acmeShopPriceList", "Acme Shop Price List", null, [], []]], false, ["core-agent"]],
    "the declaration reads under the new names; the copy is not a template; what the manifest adds to a core agent stays",
  );
  ok(read(path.join(out, "pack.ts")).includes('clis: { acmeShopStock: "packs/acme-shop/engine/acme-shop-stock-cli.ts" }, server: "packs/acme-shop/server/acme-shop-stock.ts", runs: { actions: { "acme-shop-counter": "Count Acme Shop Stock" } }'), "paths, keys and titles in the declaration: an object key that is no longer an identifier is written as a string");
  same(
    read(path.join(out, "engine", "acme-shop-stock-cli.ts")),
    'import { ACME_SHOP_STOCK_MAX, countAcmeShopStock, type AcmeShopStockConfig } from "./acme-shop-stock.js";\nexport const acmeShopPriceList = "/api/acme-shop-price-list";\nexport const ACME_SHOP_PRICE_LIST = 1;\n// AcmeShopPriceListTab, acme_shop_price_list, Acme Shop Price List\nfetch("/api/acme-shop-stock");\n',
    "every spelling of a module id becomes the same spelling of the new one: constants, functions, types, files, routes",
  );
  same(read(path.join(out, "agents", "acme-shop-counter.md")), "---\nid: acme-shop-counter\njob: acmeShopStock.count\n---\nYou are the acme-shop-counter. Print the acme shop stock, then stop. (`modules.acmeShopStock.enabled`)\n", "an agent file: its id, its job, the module's switch — and a word of a sentence stays words");
  same([read(path.join(out, "agents", "acme-shop-stock-auditor.md")).includes("Stage `acme_shop_stock_audit`."), read(path.join(out, "client", "acme-shop-stock.css")), read(path.join(out, "client", "AcmeShopStockTab.tsx"))], [true, ".acme-shop-stock-row { }\n", 'import "./acme-shop-stock.css";\n'], "a stage id, a CSS class, an import");
  ok(fs.readFileSync(path.join(out, "client", "logo.png")).equals(fs.readFileSync(path.join(tpl, "client", "logo.png"))), "a file that is not text is copied as it is");
  same(JSON.parse(read(path.join(out, "pack.json"))).description, "Acme Shop: started from a copy of the demo pack. Say here what it brings.", "pack.json describes the copy");
  ok(/^# acme-shop\n/.test(read(path.join(out, "README.md"))) && read(path.join(out, "README.md")).includes("| module | `stock` | `acmeShopStock` |") && read(path.join(out, "README.md")).includes("`!/packs/acme-shop/`"), "the copy's README says what was renamed and how to track it");
  same(listInstalled(checkout).map((p) => [p.name, p.origin, p.template]), [["acme-shop", "installed on this machine", false], ["starter", "shipped with the swarm", true]], "the copy is found beside the template: installed on this machine, not a template");
  same(templatePacks(checkout), ["starter"], "… so the next `pack new` copies the template again, not the copy");

  // What is refused, before anything is written.
  const problems = (name: string, taken = {}): string => planNewPack(name, { checkout, taken }).problems.join(" | ");
  for (const bad of ["Acme", "2x", "a--b", "acme_shop", "acme shop", "", "../x", "a".repeat(41)]) ok(/is not a name for a new pack/.test(problems(bad)), `'${bad}' is not a name for a new pack`);
  ok(/packs\/acme-shop exists already/.test(problems("acme-shop")) && /packs\/starter exists already/.test(problems("starter")), "a name that exists is refused: the copy made before, the template itself");
  ok(/the module 'takenStock' that a pack named 'taken' would bring is taken already/.test(problems("taken", { modules: ["takenStock"] })), "a module id the core has taken");
  ok(/the config block 'blockStock' that a pack named 'block' would bring is taken already/.test(problems("block", { configBlocks: ["blockStock"] })), "a config block the core has taken");
  write(path.join(checkout, "agents", "core-counter.md"), "---\nid: core-counter\n---\n");
  ok(/the agent 'core-counter' that a pack named 'core' would bring is taken already/.test(problems("core")), "an agent the core has");
  write(path.join(checkout, "packs", "other", "pack.ts"), 'const pack: PackDefinition = { name: "other", modules: [{ id: "otherStock", title: "Other" }] };\nexport default pack;\n');
  ok(/the module 'otherStock' that a pack named 'other' would bring is taken already/.test(problems("other")) || /packs\/other exists already/.test(problems("other")), "a name another pack here has");
  write(path.join(checkout, "packs", "elsewhere", "pack.ts"), 'const pack: PackDefinition = { name: "elsewhere", modules: [{ id: "freeStock", title: "Elsewhere" }] };\nexport default pack;\n');
  ok(/the module 'freeStock' that a pack named 'free' would bring is taken already/.test(problems("free")), "a module id another pack here has taken");
  same(createPack(planNewPack("free", { checkout }), checkout).ok || fs.existsSync(path.join(checkout, "packs", "free")), false, "nothing is written for a plan with a problem");
  write(path.join(checkout, "packs", "second", "pack.json"), JSON.stringify({ template: true }));
  write(path.join(checkout, "packs", "second", "pack.ts"), 'const pack: PackDefinition = { name: "second", modules: [] };\nexport default pack;\n');
  ok(/more than one pack under packs\/ says "template": true .*second, starter/.test(problems("fresh")), "two templates: which one is the demo is not guessed");
  fs.rmSync(path.join(checkout, "packs", "second"), { recursive: true });
  fs.rmSync(path.join(checkout, "packs", "starter"), { recursive: true });
  ok(/there is no demo pack to copy/.test(problems("fresh")), "no template: nothing to copy");
  same(packDirs(checkout).filter((n) => n.startsWith(".")), [], "no half-written directory is left in packs/");
}

if (!demoPackHere(REPO)) {
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`pack-new: ok — ${checks} checks (the demo pack is not in this copy: the names and the copying were checked on a made-up template)`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 2. A fresh clone, as a git repository of its own: what is tracked, what is ignored
// ---------------------------------------------------------------------------
const clone = path.join(tmp, "clone");
freshClone(REPO, clone);
const data = path.join(tmp, "data");
fs.mkdirSync(path.join(data, ".swarm"), { recursive: true });
const env: NodeJS.ProcessEnv = { ...withoutDataDir(process.env), ...dataDir(data), GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull };
delete env.SWARM_RUN_ID;
function git(...args: string[]): string {
  const r = spawnSync("git", ["-C", clone, "-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}
const ignored = (file: string): boolean => spawnSync("git", ["-C", clone, "check-ignore", "-q", file], { env }).status === 0;
const status = (): string[] => git("status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean);
function cli(...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [path.join(REPO, "node_modules", "tsx", "dist", "cli.mjs"), path.join(clone, "engine", "cli.ts"), "pack", ...args], { cwd: clone, encoding: "utf8", env, timeout: 300_000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const registry = (): string => read(path.join(clone, "packs", "index.ts"));
/** The lines of `pack list` that name a pack. */
const packLines = (out: string): string[] => out.split("\n").filter((l) => /^[a-z0-9][a-z0-9-]* {2}\[/.test(l));
const demoBefore = filesOf(path.join(clone, "packs", EXAMPLE_PACK)).map((f) => [f, read(path.join(clone, "packs", EXAMPLE_PACK, f))]);

git("init", "-q");
git("add", "-A");
git("commit", "-q", "-m", "the tree");
const tracked = git("ls-files", "--", "packs").split("\n").filter(Boolean);
same(tracked.filter((f) => !f.startsWith(`packs/${EXAMPLE_PACK}/`)), ["packs/README.md"], "of packs/ git tracks the README and the demo pack, nothing else");
ok(["pack.ts", "pack.json", "README.md", "agents/greeter.md", "engine/greeting.ts", "server/greeting.ts", "client/GreetingTab.tsx", "tests/greeting.test.ts"].every((f) => tracked.includes(`packs/${EXAMPLE_PACK}/${f}`)), `the demo pack is tracked, whole (${tracked.length - 1} files)`);
ok(!git("ls-files").split("\n").some((f) => f.startsWith("examples/")), "… and there is no folder of examples beside it");
same(status(), [], "the clone is a clean checkout");

// A pack someone drops into packs/, and everything that is generated around it.
for (const [f, text] of [["pack.ts", 'import type { PackDefinition } from "../../engine/modules.js";\n\nconst pack: PackDefinition = { name: "foo", modules: [] };\n\nexport default pack;\n'], ["pack.json", '{ "description": "Foo." }\n'], ["engine/foo.ts", "export const foo = 1;\n"], ["agents/foo-agent.md", "---\nid: foo-agent\n---\n"]]) write(path.join(clone, "packs", "foo", f), text);
ok(ignored("packs/foo") && ignored("packs/foo/pack.ts") && ignored("packs/foo/engine/foo.ts"), "a pack dropped into packs/foo is ignored by git");
ok(!ignored(`packs/${EXAMPLE_PACK}/pack.ts`) && !ignored(`packs/${EXAMPLE_PACK}/engine/another.ts`) && !ignored("packs/README.md"), "packs/hello-world and the README are not");
const listed = cli("list");
same([listed.code, packLines(listed.out)], [0, ["foo  [available, not enabled — installed on this machine]  modules: none; agents: foo-agent", `${EXAMPLE_PACK}  [available, not enabled — shipped with the swarm]  modules: greeting; agents: greeter, greeting-reviewer`]], "the dropped pack is found with no other step and listed beside the demo pack: available, not enabled, and where each came from");
ok(ignored("packs/index.ts") && fs.existsSync(path.join(clone, "packs", "index.ts")), "the list of packs the command wrote is ignored too");
same(status(), [], "… so a pack put into the packs folder does not dirty the checkout");

// ---------------------------------------------------------------------------
// 3. pack new
// ---------------------------------------------------------------------------
same([cli("new").code, cli("new", "a", "b").code, cli("new", "acme", "--force").code, cli("new", "acme", "--name", "x").code], [2, 2, 2, 2], "pack new takes one name and nothing else: usage");
const created = cli("new", "acme-reports");
same(created.code, 0, `pack new acme-reports: ${created.err}`);
for (const re of [
  /^created packs\/acme-reports: a copy of the demo pack \(packs\/hello-world\), 13 files, under names of its own$/m,
  /^ {2}pack {10}hello-world → acme-reports$/m,
  /^ {2}module {8}greeting → acmeReports$/m,
  /^ {2}config block {2}greeting → acmeReports$/m,
  /^ {2}title {9}Greeting → Acme Reports$/m,
  /^ {2}agent {9}greeter → acme-reports-greeter$/m,
  /^ {2}agent {9}greeting-reviewer → acme-reports-reviewer$/m,
  /^typecheck against the core: ok \(engine, server, client, tests\)$/m,
  /^1\. Nothing is enabled yet\. Enable the pack: Settings → Modules → Packs, or add "acme-reports" to "packs" in \.swarm\/config\.json, and switch on the modules you want \(modules\.acmeReports\.enabled\)\.$/m,
  /^2\. Restart the swarm/m,
  /^3\. Make it yours: it still does what the demo does\./m,
  /^4\. Test it: npx tsx packs\/acme-reports\/tests\/acme-reports\.test\.ts runs its own test, npm test everything\.$/m,
  /^5\. Keep it: git ignores packs\/acme-reports\/ in this checkout\. Make it a repository of its own \(git init packs\/acme-reports\), or track it here by adding the line !\/packs\/acme-reports\/ to \.gitignore\.$/m,
]) ok(re.test(created.out), `pack new prints ${re}`);
const copy = path.join(clone, "packs", "acme-reports");
same(
  filesOf(copy),
  ["README.md", "agents/acme-reports-greeter.md", "agents/acme-reports-reviewer.md", "client/AcmeReportsTab.tsx", "client/acme-reports.css", "client/index.tsx", "engine/acme-reports-cli.ts", "engine/acme-reports-store.ts", "engine/acme-reports.ts", "pack.json", "pack.ts", "server/acme-reports.ts", "tests/acme-reports.test.ts"],
  "the copy has every file of the demo, each under the new name",
);
{
  const d = describePack(copy);
  same(
    [d.problems, d.contents.declaredName, d.contents.modules.map((m) => [m.id, m.title, m.configPath, m.agents, m.tabs, m.server]), d.contents.agents, d.contents.template ?? false],
    [[], "acme-reports", [["acmeReports", "Acme Reports", "acmeReports", ["acme-reports-greeter", "acme-reports-reviewer"], ["Acme Reports"], true]], ["acme-reports-greeter", "acme-reports-reviewer"], false],
    "the names are consistent: the pack is named after its directory; the module id, its config block and its title come from the name; the agents the module lists are the agent files there are",
  );
  const declaration = read(path.join(copy, "pack.ts"));
  ok(declaration.includes('clis: { acmeReports: "packs/acme-reports/engine/acme-reports-cli.ts" }') && declaration.includes('server: "packs/acme-reports/server/acme-reports.ts"') && declaration.includes('id: "acmeReports",\n          label: "Acme Reports"') && declaration.includes('runs: { actions: { "acme-reports-greeter": "Write Acme Reports" }, budgetsUsd: { "acme-reports-greeter": 1 } }'), "… the paths in the declaration point into the copy, the tab has the module's id and title, the runs are named for the new agent");
  for (const f of ["engine/acme-reports-cli.ts", "server/acme-reports.ts"]) ok(fs.existsSync(path.join(copy, f)), `… and ${f} is there`);
  same([read(path.join(copy, "agents", "acme-reports-greeter.md")).match(/^id: .*$/m)?.[0], read(path.join(copy, "agents", "acme-reports-reviewer.md")).match(/^id: .*$/m)?.[0]], ["id: acme-reports-greeter", "id: acme-reports-reviewer"], "each agent file declares the id it is named after");
  ok(read(path.join(copy, "agents", "acme-reports-greeter.md")).includes("`npx tsx packs/acme-reports/engine/acme-reports-cli.ts`") && read(path.join(copy, "agents", "acme-reports-greeter.md")).includes("--by acme-reports-greeter"), "… and calls the copy's own CLI under its own name");
  const server = read(path.join(copy, "server", "acme-reports.ts"));
  ok(server.includes('app.get("/api/acme-reports"') && server.includes('app.post("/api/acme-reports/ask"') && server.includes('id: "acmeReports"') && server.includes('agent: "acme-reports-greeter"') && read(path.join(copy, "client", "AcmeReportsTab.tsx")).includes("${BASE}/api/acme-reports/ask") && read(path.join(copy, "client", "index.tsx")).includes('acmeReports: { tabs: { acmeReports: lazy(() => import("./AcmeReportsTab")) } }'), "its routes, its server module and its tab are its own");
  ok(read(path.join(copy, "engine", "acme-reports-store.ts")).includes('path.join(SWARM_DIR, "acmeReports", "note.json")') && read(path.join(copy, "engine", "acme-reports-store.ts")).includes('configBlock<AcmeReportsConfig>(loadConfig(), "acmeReports")'), "… and so are its file of state and its block of the config");
  // Nothing of the demo's names is left: the copy shares no id, route, file or class with it.
  const left: string[] = [];
  for (const f of filesOf(copy)) {
    const body = f === "README.md" ? read(path.join(copy, f)).replace(/`(?:greeting|Greeting|greeter|greeting-reviewer|hello-world|packs\/hello-world)`/g, "") : read(path.join(copy, f));
    // (The new agent is called after the old one, and one type of the demo's store is named after what the agent writes.)
    const text = `${f}\n${body}`.replace(/acme-reports-greeter/g, "").replace(/GreeterNote/g, "");
    for (const re of [/hello-world/, /greeting/i, /greeter/i]) if (re.test(text)) left.push(`${f}: ${re}`);
  }
  same(left, [], "no name of the demo pack is left in the copy (its README says what each was, and nothing else)");
  same(JSON.parse(read(path.join(copy, "pack.json"))), { description: "Acme Reports: started from a copy of the demo pack. Say here what it brings." }, "pack.json describes the copy, which is not the demo");
}
same(filesOf(path.join(clone, "packs", EXAMPLE_PACK)).map((f) => [f, read(path.join(clone, "packs", EXAMPLE_PACK, f))]), demoBefore, "the demo pack is untouched");
ok(/import acmeReports from "\.\/acme-reports\/pack\.js";/.test(registry()) && /INSTALLED_PACKS: PackDefinition\[\] = \[acmeReports, foo, helloWorld\];/.test(registry()), "the list of packs was rewritten: the copy is found from now on");
same(packLines(cli("list").out)[0], "acme-reports  [available, not enabled — installed on this machine]  modules: acmeReports; agents: acme-reports-greeter, acme-reports-reviewer", "pack list: the copy is available, not enabled, installed on this machine");
same(status(), [], "git ignores the new pack: creating one does not dirty the checkout");

function run(what: string, cmd: string, args: string[], runEnv: NodeJS.ProcessEnv = env): string {
  const r = spawnSync(cmd, args, { cwd: clone, env: { ...runEnv, SWARM_NO_PACK_CHECK: "skip", SWARM_EXAMPLE_PACK_CHECK: "skip" }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  checks++;
  assert.equal(r.status, 0, `with the pack \`pack new\` created, ${what} failed (the clone is kept at ${clone}):\n${out.slice(-6000)}`);
  return out;
}
const bin = (name: string): string => path.join(REPO, "node_modules", ".bin", name);
// The copy typechecks: the command said so, and so do the projects themselves (the copy's files are part of each).
run("the typecheck of the engine and the packs' engine code", "npm", ["run", "--silent", "typecheck"]);
run("the typecheck of the server and the packs' server code", bin("tsc"), ["--noEmit", "-p", "ui/server"]);
run("the typecheck of the client and the packs' client code", bin("tsc"), ["--noEmit", "-p", "ui/client"]);
run("the typecheck of the tests and the packs' tests", bin("tsc"), ["--noEmit", "-p", "tests"]);
// Its tests pass under the new name, beside the demo's.
const packTests = run("npm run test:packs", "npm", ["run", "--silent", "test:packs"], withoutDataDir(env));
ok(/^acmeReports: ok — \d+ checks$/m.test(packTests) && /^greeting: ok — \d+ checks$/m.test(packTests), "the copy's own test passes under its new name, and the demo's still does");
same(/^acmeReports: ok — (\d+) checks$/m.exec(packTests)?.[1], /^greeting: ok — (\d+) checks$/m.exec(packTests)?.[1], "… with as many checks");
// The two can be enabled together: no id, config block or agent is shared.
write(path.join(data, ".swarm", "config.json"), JSON.stringify({ version: 6, packs: [EXAMPLE_PACK, "acme-reports"], modules: { greeting: { enabled: true }, acmeReports: { enabled: true } }, greeting: { name: "Ada" }, acmeReports: { name: "Grace", shout: true } }));
const checked = run("config-check with both packs enabled", bin("tsx"), ["engine/cli.ts", "config-check"]);
ok(/^ok: /m.test(checked) && !/problem|taken|more than once/i.test(checked), "the config with the demo pack and the copy both enabled is valid");
const rendered = JSON.parse(run("render with both packs enabled", bin("tsx"), ["engine/cli.ts", "render"]).replace(/^[^{]*/, ""));
same([rendered.problems, ["greeter.md", "acme-reports-greeter.md"].map((f) => fs.existsSync(path.join(clone, ".claude", "agents", f)))], [[], [true, true]], "… and the agents of both are rendered, without a problem");
same(JSON.parse(run("the copy's CLI", bin("tsx"), ["packs/acme-reports/engine/acme-reports-cli.ts", "show"])), { acmeReports: "HELLO, GRACE!", name: "Grace", note: null }, "the copy's CLI reads the copy's block of the config");
same(packLines(cli("list").out).map((l) => l.split("  ").slice(0, 2).join("  ")), ["acme-reports  [enabled — installed on this machine]", "foo  [available, not enabled — installed on this machine]", `${EXAMPLE_PACK}  [enabled — shipped with the swarm]`], "pack list says which the config enables");
fs.rmSync(path.join(data, ".swarm", "config.json"));
// Tracking it here takes one more line.
fs.appendFileSync(path.join(clone, ".gitignore"), "!/packs/acme-reports/\n");
same([shippedPackNames(clone), status().filter((l) => !l.includes(".claude/")).map((l) => l.replace(/^(\?\? packs\/acme-reports\/).*$/, "$1…")).filter((l, i, a) => a.indexOf(l) === i)], [["acme-reports", EXAMPLE_PACK], [" M .gitignore", "?? packs/acme-reports/…"]], "one more `!/packs/<name>/` line in .gitignore and the pack is tracked by this repository: nothing else changes");
git("checkout", "--", ".gitignore");

// ---------------------------------------------------------------------------
// 4. What is refused
// ---------------------------------------------------------------------------
const before = packDirs(clone).sort();
const refused: Array<[string, RegExp, string]> = [
  ["Acme", /'Acme' is not a name for a new pack: lower-case letters and digits, words joined by single dashes, starting with a letter/, "upper case"],
  ["2x", /'2x' is not a name for a new pack/, "a digit first"],
  ["a--b", /'a--b' is not a name for a new pack/, "two dashes"],
  ["acme_reports", /'acme_reports' is not a name for a new pack/, "an underscore"],
  ["../acme", /is not a name for a new pack/, "a path"],
  [EXAMPLE_PACK, /packs\/hello-world exists already/, "the demo pack's own name"],
  ["acme-reports", /packs\/acme-reports exists already — choose another name, or remove it first/, "a pack that was created before"],
  ["foo", /packs\/foo exists already/, "a pack someone put there"],
  ["slack", /the module 'slack' that a pack named 'slack' would bring is taken already/, "the id of a core module"],
  ["workflow", /the config block 'workflow' that a pack named 'workflow' would bring is taken already/, "a block of the core's config"],
];
for (const [name, re, what] of refused) {
  const r = cli("new", name, "--no-typecheck");
  ok(r.code === 1 && r.err.startsWith("not created — ") && re.test(r.err) && r.out === "", `pack new refuses ${what} (${r.err.trim().split("\n").pop()})`);
}
same(packDirs(clone).sort(), before, "… and none of them wrote anything");
// A name under which the copy does not compile (a word of the demo's own payload): created, checked, taken away again.
const clash = cli("new", "note");
ok(clash.code === 1 && /not created — note: the copy does not compile under this name/.test(clash.err) && /packs\/note\/.*error TS\d+/.test(clash.err) && /packs\/note was removed again/.test(clash.err), `a name that collides with the demo's own code is refused by the compiler, and nothing is left (${clash.err.trim().split("\n")[0]})`);
same([packDirs(clone).sort(), registry().includes("note")], [before, false], "… not the directory, not its entry in the list of packs");
// One word: the common case.
const one = cli("new", "acme");
ok(one.code === 0 && /module {8}greeting → acme$/m.test(one.out) && /agent {9}greeter → acme-greeter$/m.test(one.out) && /typecheck against the core: ok \(engine, server, client, tests\)/.test(one.out), `pack new acme: a name of one word (${one.err.trim().split("\n")[0] ?? ""})`);
same(filesOf(path.join(clone, "packs", "acme")).filter((f) => /^(client|engine)\//.test(f)), ["client/AcmeTab.tsx", "client/acme.css", "client/index.tsx", "engine/acme-cli.ts", "engine/acme-store.ts", "engine/acme.ts"], "… its files");
ok(/^acme: ok — \d+ checks$/m.test(run("the test of the second copy", bin("tsx"), ["packs/acme/tests/acme.test.ts"], withoutDataDir(env))), "… and its test passes");
// Removing a copy is removing a pack.
same([cli("remove", "acme").code, cli("remove", "acme-reports").code, cli("remove", "foo").code, packDirs(clone), /= \[helloWorld\];/.test(registry())], [0, 0, 0, [EXAMPLE_PACK], true], "the copies are removed like any pack: the clone is back to the demo pack");
same(status().filter((l) => !l.includes(".claude/")), [], "… and to a clean checkout");
same(packDirs(REPO).includes("acme-reports") || packDirs(REPO).includes("foo"), false, "the working tree was not touched");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`pack-new: ok — ${checks} checks; in a clone: the demo pack is tracked, a pack dropped into packs/ and the pack \`pack new\` creates are ignored by git; the copy compiles, passes its tests under its new names and runs beside the demo`);
