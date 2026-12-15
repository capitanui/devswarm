/**
 * Installing and removing a pack: engine/pack-install.ts, the `pack` commands
 * of the engine CLI, and the server's /api/packs routes.
 *
 * Everything happens in a fresh clone of this checkout made under the
 * system's temporary directory, so no pack ever ends up in the working tree.
 * A clone has the demo pack in its packs folder: the test first looks at how
 * it and a folder dropped beside it are listed, then removes both and goes on
 * from an empty packs folder (the demo pack is then one more source to
 * install from: this checkout's copy of it). In a copy of the tree made
 * without packs (tests/no-pack-build.test.ts) the packs folder is empty from
 * the start, and the demo pack is installed from the copy that test keeps
 * outside the tree.
 * The sources are local folders and local bare git repositories: no network.
 * The server is started from the clone on a free port; no agent is run.
 *
 *   1. reading a pack's declaration without running it
 *   2. the CLI: add from a folder, add from a git repository, what is refused,
 *      the typecheck against the core, list, remove and its guard
 *   3. the routes: token and Origin, preview → confirm, the audit log, remove
 *   4. the same under the server's `dev` script — the way `npm start` runs it,
 *      restarted when a file it loaded changes: an install or a removal, from
 *      Settings or from the command line, does not restart it
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXAMPLE_PACK, demoPackHere, demoPackSource, freshClone } from "./clone.ts";
import { dataDir, useDataDir } from "./data-dir.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pack-install-test-")));
/** Where the commands and the server of this test fetch sources to: a directory of the test's own, so what they leave can be counted. */
const staging = path.join(tmp, "staging");
fs.mkdirSync(staging);
const stagedLeft = (): string[] => fs.readdirSync(staging).filter((n) => n.startsWith("swarm-pack-"));
useDataDir(path.join(tmp, "import-root"));

const install = await import("../engine/pack-install.ts");

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}
function ok(cond: unknown, what: string): void {
  checks++;
  assert.ok(cond, what);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

// ---------------------------------------------------------------------------
// 1. The declaration, read as text
// ---------------------------------------------------------------------------
{
  const decl = install.readDeclaration(`
    import type { PackDefinition } from "../../engine/modules.js";
    const str = { t: "string" }; // not the declaration
    /* a { brace in a comment */
    const pack: PackDefinition = {
      name: "tiny-pack", // the directory
      modules: [
        {
          id: 'tiny',
          title: "Tiny \\"one\\"",
          config: { path: "tiny", schema: { t: "object", fields: { a: str, b: { t: "string", pattern: /^[\\w.-]+\\/[\\w.-]+$/ } } } },
          agents: ["tiny-agent", ...more],
          server: "packs/tiny-pack/server/tiny.ts",
          tabs: [{ id: "tiny", label: "Tiny", icon: ["M1 1h2"] }],
          runs: { budgetsUsd: { "tiny-agent": 1 } },
        },
      ],
    };
    export default pack;
  `);
  same(decl.name, "tiny-pack", "the name of a declaration is read");
  const m = (decl.modules as any[])[0];
  same([m.id, m.title, m.config.path, m.agents, m.server, m.tabs[0].label, m.config.schema.fields.a, m.runs.budgetsUsd["tiny-agent"]], ["tiny", 'Tiny "one"', "tiny", ["tiny-agent"], "packs/tiny-pack/server/tiny.ts", "Tiny", undefined, undefined], "strings, lists and objects are read; a constant, a spread, a pattern and a number are left out");
  same(install.readDeclaration('export default { name: "x", modules: [] } satisfies PackDefinition;').name, "x", "an `export default { … }` is read too");
  assert.throws(() => install.readDeclaration("export const nothing = 1;"), /no `const pack: PackDefinition/);
  checks++;
  assert.throws(() => install.readDeclaration('const pack: PackDefinition = { name: "x", modules: ['), /does not end/);
  checks++;

  const example = install.describePack(demoPackSource(REPO));
  same(example.problems, [], "the example pack is described without a problem");
  same(
    [example.contents.declaredName, example.contents.modules.map((x) => [x.id, x.title, x.server, x.tabs]), example.contents.agents, example.contents.commands, example.contents.connectorPresets, example.contents.code.tests],
    [EXAMPLE_PACK, [["greeting", "Greeting", true, ["Greeting"]]], ["greeter", "greeting-reviewer"], [], [], 1],
    "… its module, agents and code are listed",
  );
  ok(install.contentsLines(example.contents).some((l) => /modules: greeting — Greeting \(server routes, tab Greeting\)/.test(l)), "… in lines for a terminal");
  same([install.isGitUrl("https://git.example.test/a/b.git"), install.isGitUrl("git@git.example.test:a/b.git"), install.isGitUrl("file:///tmp/x.git"), install.isGitUrl("/tmp/x"), install.isGitUrl("./x"), install.isGitUrl("C:/x")], [true, true, true, false, false, false], "a source is a git address or a path");
  same(install.shownSource("https://ada:s3cret-token@git.example.test/a/b.git"), "https://git.example.test/a/b.git", "the user and password of a URL are never shown or logged");
  same([install.validPackName("our-pack"), install.validPackName("Our"), install.validPackName("../x"), install.validPackName(""), install.validPackName("a".repeat(65))], [true, false, false, false, false], "a pack name");
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------
const sources = path.join(tmp, "sources");
/** A small pack of its own name, with one of each thing an install reports. */
function makePack(dir: string, name: string, extra: { brokenEngine?: boolean } = {}): string {
  write(
    path.join(dir, "pack.ts"),
    `import type { PackDefinition } from "../../engine/modules.js";\n\nconst pack: PackDefinition = {\n  name: "${name}",\n  modules: [{ id: "tinyNotes", title: "Tiny notes", description: "Keeps a note.", config: { path: "tinyNotes", schema: { t: "object", fields: { text: { t: "string" } } } }, agents: ["tiny-writer"], clis: { tiny: "packs/${name}/engine/tiny.ts" } }],\n};\n\nexport default pack;\n`,
  );
  write(path.join(dir, "pack.json"), JSON.stringify({ description: "A tiny pack for a test." }));
  write(path.join(dir, "agents", "tiny-writer.md"), "---\nid: tiny-writer\ndescription: Writes a note.\ntier: fast\njob: test\n---\n\nYou write one note.\n");
  write(path.join(dir, "commands", "tiny-note.md"), "---\ndescription: Write a note.\n---\n\nWrite a note.\n");
  write(path.join(dir, "connector-presets", "tiny-gateway.json"), "{}\n");
  write(path.join(dir, "fragments", "feature-analyst", "context.md"), "A line for the analyst.\n");
  write(path.join(dir, "engine", "tiny.ts"), extra.brokenEngine ? 'import { DEFAULT_CONFIG } from "../../../engine/config.js";\n\nexport const version: string = DEFAULT_CONFIG.version;\n' : 'import { DEFAULT_CONFIG } from "../../../engine/config.js";\n\nexport const version: number = DEFAULT_CONFIG.version;\n');
  return dir;
}
const git = (cwd: string, args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
/** A bare repository holding the pack in `dir` — what a git URL names. */
function bareRepo(dir: string, to: string): string {
  git(dir, ["init", "-q"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "a pack"]);
  git(path.dirname(to), ["clone", "-q", "--bare", dir, to]);
  fs.rmSync(path.join(dir, ".git"), { recursive: true, force: true });
  return to;
}
const tinyDir = makePack(path.join(sources, "work", "tiny"), "tiny-pack");
const tinyBare = bareRepo(tinyDir, path.join(sources, "tiny-pack.git"));
const brokenDir = makePack(path.join(sources, "broken"), "broken-pack", { brokenEngine: true });
const notAPack = path.join(sources, "not-a-pack");
write(path.join(notAPack, "README.md"), "nothing here\n");
const linked = makePack(path.join(sources, "with-link"), "link-pack");
fs.symlinkSync(os.homedir(), path.join(linked, "home"), "dir");
const badName = makePack(path.join(sources, "bad-name"), "Bad_Name");

// ---------------------------------------------------------------------------
// 2. The CLI, in a fresh clone
// ---------------------------------------------------------------------------
const clone = path.join(tmp, "clone");
freshClone(REPO, clone, { registry: true });
const data = path.join(tmp, "data");
fs.mkdirSync(path.join(data, ".swarm"), { recursive: true });
const packsOf = () => fs.readdirSync(path.join(clone, "packs")).filter((n) => !["README.md", "index.ts"].includes(n)).sort();
const registry = () => fs.readFileSync(path.join(clone, "packs", "index.ts"), "utf8");
const cliEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...dataDir(data), SWARM_PACK_STAGING_DIR: staging };
  delete env.SWARM_RUN_ID;
  return env;
};
function cli(args: string[], entry = "cli.ts"): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [path.join(REPO, "node_modules", "tsx", "dist", "cli.mjs"), path.join(clone, "engine", entry), ...(entry === "cli.ts" ? ["pack"] : []), ...args], { cwd: clone, encoding: "utf8", env: cliEnv(), timeout: 240_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
{
  // --- what is in the packs folder is found by itself, and says where it came from ---
  if (demoPackHere(REPO)) {
  const demoLine = `${EXAMPLE_PACK}  [available, not enabled — shipped with the swarm]  modules: greeting; agents: greeter, greeting-reviewer`;
  const first = cli(["list"]);
  same([first.code, first.out.split("\n")[0], packsOf()], [0, demoLine, [EXAMPLE_PACK]], "pack list in a fresh clone: the demo pack, found by itself, available and not enabled, shipped with the swarm");
  ok(/A pack that is not enabled does nothing\. Enable one under Settings → Modules → Packs/.test(first.out), "… and how to enable one");
  same([install.shippedPackNames(clone), install.listInstalled(clone).map((p) => [p.name, p.shipped, p.origin, p.template, p.agents])], [[EXAMPLE_PACK], [[EXAMPLE_PACK, true, "shipped with the swarm", true, ["greeter", "greeting-reviewer"]]]], "the same from the engine: the pack this repository tracks, and the one `pack new` copies");
  // A folder dropped into packs/ by hand — no command, no registration: the next command finds it.
  fs.cpSync(tinyDir, path.join(clone, "packs", "tiny-pack"), { recursive: true });
  const dropped = cli(["list"]);
  same(dropped.out.split("\n").filter((l) => /^\S/.test(l)).slice(0, 2), [demoLine, "tiny-pack  [available, not enabled — installed on this machine]  modules: tinyNotes; agents: tiny-writer"], "a folder dropped into packs/ is listed with no other step, available and not enabled, installed on this machine");
  same(install.listInstalled(clone).map((p) => [p.name, p.shipped, p.template]), [[EXAMPLE_PACK, true, true], ["tiny-pack", false, false]], "… and it is not one the repository ships");
  same([cli(["remove", "tiny-pack"]).code, packsOf()], [0, [EXAMPLE_PACK]], "it is removed again");
  const gone = cli(["remove", EXAMPLE_PACK]);
  ok(gone.code === 0 && /it ships with the swarm, so git now shows its files as deleted: `git checkout -- packs\/hello-world` brings it back/.test(gone.out), "removing the demo pack works like any other, and says that the repository tracks it");
  }
  same([cli(["list"]).code, cli(["list"]).out.trim()], [0, "no pack is installed (packs/ holds none)"], "pack list: none once the packs folder is empty");
  // A checkout where the generated registry is not there yet (nothing that writes it has run): the command writes it and runs.
  fs.rmSync(path.join(clone, "packs", "index.ts"));
  const bare = cli(["list"]);
  same([bare.code, bare.out.trim(), registry().includes("INSTALLED_PACKS: PackDefinition[] = [];")], [0, "no pack is installed (packs/ holds none)", true], `pack list without packs/index.ts: the registry is written and the command runs (${bare.err.trim().split("\n").pop()})`);
  same(cli([]).code, 2, "pack without a command: usage");
  same(cli(["add"]).code, 2, "pack add without a source: usage");

  // --- what is refused, before anything is written ---
  const refused: Array<[string[], RegExp, string]> = [
    [[path.join(sources, "nowhere")], /does not exist/, "a folder that does not exist"],
    [[notAPack], /has no pack\.ts: this is not a pack/, "a folder without pack.ts"],
    [[linked], /contains symbolic links \(home\)/, "a folder with a symbolic link in it"],
    [[badName], /declares the name 'Bad_Name', which is not a pack name/, "a pack whose name is not one"],
    [[tinyDir, "--name", "Other_Name"], /'Other_Name' is not a pack name/, "a name that is not one"],
    [[tinyDir, "--name", "other-name"], /declares the name 'tiny-pack': a pack is installed under the name it declares/, "a name that is not the pack's"],
    [[path.join(clone, "packs")], /inside this checkout's packs\/ already/, "the packs directory itself"],
    [["file://" + path.join(sources, "no-such-repo.git")], /git clone failed/, "a repository that cannot be cloned"],
  ];
  for (const [args, re, what] of refused) {
    const r = cli(["add", ...args, "--no-typecheck"]);
    ok(r.code === 1 && /^not installed/.test(r.err) && re.test(r.err), `pack add refuses ${what} (${r.err.trim().split("\n").pop()})`);
  }
  same(packsOf(), [], "… and nothing was installed");
  same(stagedLeft(), [], "… and no fetched copy is left behind");

  // --- a folder is copied ---
  const added = cli(["add", demoPackSource(REPO)]);
  same(added.code, 0, `pack add <folder>: ${added.err}`);
  ok(new RegExp(`installed packs/${EXAMPLE_PACK} \\(copied from `).test(added.out), "it says where it was installed, and from where");
  for (const re of [/modules: greeting — Greeting/, /agents: greeter, greeting-reviewer/, /commands: none/, /connector presets: none/, /prompt fragments for: none/, /typecheck against the core: ok \(engine, server, client, tests\)/, /A pack is code that runs inside the swarm with your credentials, from the moment it is installed/, /Nothing is enabled yet\./, /Restart the swarm/]) ok(re.test(added.out), `… and prints ${re}`);
  same(packsOf(), [EXAMPLE_PACK], "the pack is under packs/");
  const st = fs.lstatSync(path.join(clone, "packs", EXAMPLE_PACK));
  same([st.isDirectory(), st.isSymbolicLink(), fs.existsSync(path.join(clone, "packs", EXAMPLE_PACK, ".git"))], [true, false, false], "… a real directory, and a copy has no .git");
  ok(registry().includes(`import helloWorld from "./${EXAMPLE_PACK}/pack.js";`), "the registry lists it");
  same(fs.existsSync(path.join(data, ".swarm", "config.json")), false, "nothing is enabled by an install: the config is not touched");
  // (Under the name this repository tracks, it counts as shipped wherever the clone's .gitignore says so.)
  same(cli(["list"]).out.split("\n")[0], `${EXAMPLE_PACK}  [available, not enabled — ${install.shippedPackNames(clone).includes(EXAMPLE_PACK) ? "shipped with the swarm" : "installed on this machine"}]  modules: greeting; agents: greeter, greeting-reviewer`, "pack list shows it, not enabled");
  const again = cli(["add", demoPackSource(REPO), "--no-typecheck"]);
  ok(again.code === 1 && /already installed \(packs\/hello-world\)/.test(again.err), "installing it a second time is refused");

  // --- a repository is cloned ---
  const cloned = cli(["add", "file://" + tinyBare, "--no-typecheck"]);
  same(cloned.code, 0, `pack add <git URL>: ${cloned.err}`);
  ok(/installed packs\/tiny-pack \(cloned from file:\/\//.test(cloned.out), "a git URL is cloned");
  for (const re of [/modules: tinyNotes — Tiny notes/, /agents: tiny-writer/, /commands: tiny-note/, /connector presets: tiny-gateway/, /prompt fragments for: feature-analyst \(context\)/, /cloned with its \.git/]) ok(re.test(cloned.out), `… and prints ${re}`);
  ok(fs.existsSync(path.join(clone, "packs", "tiny-pack", ".git", "HEAD")), "the clone keeps its .git, so it can be updated with git");
  same(git(path.join(clone, "packs", "tiny-pack"), ["rev-list", "--count", "HEAD"]).trim(), "1", "… and it is a shallow clone of the newest commit");
  ok(/tiny-pack {2}\[available, not enabled — installed on this machine, a git clone\]/.test(cli(["list"]).out), "pack list says it is a git clone");
  ok(registry().includes('import tinyPack from "./tiny-pack/pack.js";') && registry().includes("helloWorld, tinyPack"), "the registry lists both");

  // --- remove, and its guard ---
  write(path.join(data, ".swarm", "config.json"), JSON.stringify({ version: 6, packs: ["tiny-pack"] }));
  ok(/tiny-pack {2}\[enabled — installed on this machine, a git clone\]/.test(cli(["list"]).out), "pack list says which pack the config lists");
  const guarded = cli(["remove", "tiny-pack"]);
  ok(guarded.code === 1 && /listed in "packs" of the config: take it out first .* or remove it with --force/.test(guarded.err) && packsOf().includes("tiny-pack"), "pack remove refuses a pack the config lists");
  write(path.join(data, ".swarm", "config.local.json"), JSON.stringify({ version: 6, packs: [] }));
  same(cli(["remove", "tiny-pack"]).code, 0, "… the local layer's list is the one in effect: not listed there, it is removed");
  same([packsOf(), registry().includes("tinyPack")], [[EXAMPLE_PACK], false], "the directory is gone and the registry rewritten");
  fs.rmSync(path.join(data, ".swarm", "config.local.json"));
  // A bare repository named by its path is cloned too.
  same(cli(["add", tinyBare, "--name", "tiny-pack", "--no-typecheck"]).code, 0, "a bare repository named by its path is cloned; --name may repeat the pack's name");
  const forced = cli(["remove", "tiny-pack", "--force"]);
  ok(forced.code === 0 && /removed packs\/tiny-pack/.test(forced.out) && /still listed in "packs"/.test(forced.out), "--force removes a pack the config lists, and says the config still names it");
  ok(cli(["remove", "tiny-pack"]).code === 1 && cli(["remove", "../engine"]).code === 1 && fs.existsSync(path.join(clone, "engine", "cli.ts")), "removing a pack that is not there, or a name that is not one, is refused");
  fs.rmSync(path.join(data, ".swarm", "config.json"));

  // --- a link under packs/ is never the result, and is taken away as a link ---
  const elsewhere = makePack(path.join(tmp, "elsewhere"), "link-target");
  fs.symlinkSync(elsewhere, path.join(clone, "packs", "link-target"), "dir");
  const overLink = cli(["add", elsewhere, "--no-typecheck"]);
  ok(overLink.code === 1 && /already installed/.test(overLink.err) && fs.lstatSync(path.join(clone, "packs", "link-target")).isSymbolicLink(), "a name taken by a symbolic link is not installed over");
  ok(/link-target {2}\[a symbolic link — not loaded\]/.test(cli(["list"]).out), "pack list says a link is not loaded");
  same([cli(["remove", "link-target"]).code, fs.existsSync(path.join(clone, "packs", "link-target")), fs.existsSync(path.join(elsewhere, "pack.ts"))], [0, false, true], "removing it takes the link away and leaves what it pointed at");

  // --- a pack that does not compile against the core ---
  const broken = cli(["add", brokenDir]);
  same(broken.code, 1, "a pack that does not compile: the command fails");
  ok(/typecheck against the core: 1 problem\(s\) in the pack/.test(broken.err) && /packs\/broken-pack\/engine\/tiny\.ts\(3,14\): error TS2322/.test(broken.err) && /pack remove broken-pack/.test(broken.err), "… with the compiler's line about the pack's file, and how to remove it");
  ok(packsOf().includes("broken-pack"), "… it is installed all the same (nothing is enabled), for the person to fix or remove");
  // The stand-alone entry works on its own: it is what is left when a pack breaks the engine CLI.
  same(cli(["remove", "broken-pack"], "pack-cli.ts").code, 0, "engine/pack-cli.ts removes it without loading the engine");
  same(packsOf(), [EXAMPLE_PACK], "… and the clone is back to one pack");
  same(cli(["remove", EXAMPLE_PACK]).code, 0, "the example pack is removed");
  same([packsOf(), registry().includes("INSTALLED_PACKS: PackDefinition[] = [];")], [[], true], "no pack is left, and the registry is empty again");
}

// ---------------------------------------------------------------------------
// 3. The routes, on a server started from the clone
// ---------------------------------------------------------------------------
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

async function routes(): Promise<void> {
  const root = path.join(tmp, "server-data");
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  write(path.join(clone, "ui", "client", "dist", "index.html"), "<!doctype html><html><body><div id=\"root\"></div></body></html>");
  let port = await freePort();
  // Never a port a running swarm may be using.
  while ([7717, 5173, 7727, 5183].includes(port)) port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, ...dataDir(root), SWARM_PACK_STAGING_DIR: staging, PORT: String(port), HOST: "127.0.0.1", SWARM_SERVE_DIST: "1" };
  delete env.SWARM_API;
  delete env.SWARM_RUN_ID;
  let output = "";
  const server: ChildProcess = spawn(path.join(REPO, "node_modules", ".bin", "tsx"), ["ui/server/index.ts"], { cwd: clone, env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout!.on("data", (d) => (output += d));
  server.stderr!.on("data", (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  let token = "";
  const call = async (method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${url}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  try {
    await until(async () => {
      if (server.exitCode !== null) throw new Error(`the server exited:\n${output.slice(-3000)}`);
      if (!token) {
        const f = fs.readdirSync(path.join(root, ".swarm")).find((n) => /token/.test(n) && !n.endsWith(".tmp"));
        if (!f) return false;
        token = fs.readFileSync(path.join(root, ".swarm", f), "utf8").trim();
      }
      try {
        return (await fetch(`${base}/api/features`, { headers: { authorization: `Bearer ${token}` } })).ok;
      } catch {
        return false;
      }
    }, `the server on port ${port}`, 60_000);

    // --- protected like every state-changing route ---
    const anonymous = await fetch(`${base}/api/packs/preview`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: tinyDir }) });
    same(anonymous.status, 401, "without the token a preview is refused");
    same((await fetch(`${base}/api/packs/install`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401, "… and so is an install");
    same((await fetch(`${base}/api/packs/tiny-pack`, { method: "DELETE" })).status, 401, "… and a removal");
    same((await call("POST", "/api/packs/preview", { source: tinyDir }, { origin: "https://elsewhere.example.test" })).status, 403, "a request from another origin is refused, token or not");
    same((await call("POST", "/api/packs/install", { id: "x" }, { "sec-fetch-site": "cross-site" })).status, 403, "… and a cross-site one");
    same((await call("POST", "/api/packs/preview", `source=${tinyDir}`, { "content-type": "application/x-www-form-urlencoded" })).status, 415, "a form post never reaches the route");
    same(packsOf(), [], "none of them installed anything");

    // --- the list, empty ---
    const empty = await call("GET", "/api/packs");
    same([empty.status, empty.body.packs, /code that runs inside the swarm with your credentials, from the moment it is installed/.test(empty.body.trust), /only from a source you trust/.test(empty.body.trust)], [200, [], true, true], "GET /api/packs: no pack, and the statement about trust");

    // --- preview ---
    same((await call("POST", "/api/packs/preview", {})).status, 400, "a preview needs a source");
    const bad = (await call("POST", "/api/packs/preview", { source: notAPack })).body;
    same([bad.canInstall, bad.name, /has no pack\.ts/.test(bad.problems[0])], [false, "", true], "a source that is not a pack: the preview says why");
    same((await call("POST", "/api/packs/install", { id: bad.id })).status, 400, "… and it cannot be confirmed");
    const preview = (await call("POST", "/api/packs/preview", { source: "file://" + tinyBare })).body;
    same(
      [preview.canInstall, preview.name, preview.kind, preview.problems, preview.contents.modules.map((m: any) => m.id), preview.contents.agents, preview.contents.commands, preview.contents.connectorPresets, preview.contents.fragments],
      [true, "tiny-pack", "git", [], ["tinyNotes"], ["tiny-writer"], ["tiny-note"], ["tiny-gateway"], [{ agent: "feature-analyst", sections: ["context"] }]],
      "a preview shows what the pack brings",
    );
    ok(/only from a source you trust/.test(preview.trust), "… with the statement about trust");
    same(packsOf(), [], "a preview installs nothing");
    const withSecret = (await call("POST", "/api/packs/preview", { source: "https://ada:s3cret-token@127.0.0.1:1/x.git" })).body;
    ok(withSecret.source === "https://127.0.0.1:1/x.git" && !JSON.stringify(withSecret).includes("s3cret-token"), "a URL's user and password are not sent back");

    // --- confirm ---
    same((await call("POST", "/api/packs/install", { id: "no-such-preview" })).status, 404, "an install names a preview: an unknown one is refused");
    same((await call("POST", "/api/packs/install", { source: tinyDir })).status, 404, "… and a source cannot be given to the install itself");
    // The source changes after it was looked at: what is installed is what the preview saw.
    const later = path.join(tmp, "later");
    git(tmp, ["clone", "-q", tinyBare, later]);
    write(path.join(later, "agents", "added-later.md"), "---\nid: added-later\ndescription: Not in the preview.\ntier: fast\njob: test\n---\n\nLater.\n");
    git(later, ["add", "-A"]);
    git(later, ["commit", "-q", "-m", "later"]);
    git(later, ["push", "-q", "origin", "HEAD"]);
    const done = await call("POST", "/api/packs/install", { id: preview.id });
    same([done.status, done.body.ok, done.body.name, done.body.path, done.body.enabled, done.body.restartNeeded, done.body.typecheck.ok, done.body.typecheck.projects], [200, true, "tiny-pack", path.join("packs", "tiny-pack"), false, true, true, ["engine"]], "the confirmed preview is installed, checked against the core, and not enabled");
    ok(/Restart the swarm/.test(done.body.restart) && /client built again/.test(done.body.restart) && /loaded when the server starts/.test(done.body.restart), "… and the answer says a restart, and a client rebuild in a built deployment, are needed");
    ok(/Nothing is enabled yet/.test(done.body.next[0]), "… and that nothing is enabled");
    same([packsOf(), fs.existsSync(path.join(clone, "packs", "tiny-pack", ".git")), fs.existsSync(path.join(clone, "packs", "tiny-pack", "agents", "added-later.md"))], [["tiny-pack"], true, false], "it is the copy the preview looked at, with its .git");
    same((await call("POST", "/api/packs/install", { id: preview.id })).status, 404, "a preview is confirmed once");
    same(fs.existsSync(path.join(root, ".swarm", "config.json")), false, "the config is not touched");
    const listed = (await call("GET", "/api/packs")).body.packs;
    same(listed.map((p: any) => [p.name, p.enabled, p.git, p.linked, p.modules, p.shipped, p.origin, p.agents]), [["tiny-pack", false, true, false, ["tinyNotes"], false, "installed on this machine", ["tiny-writer"]]], "GET /api/packs lists it, not enabled, with where it came from and what it brings");
    const mods = (await call("GET", "/api/modules")).body;
    same([mods.modules.some((m: any) => m.id === "tinyNotes"), mods.packs], [false, []], "… and the running server has not loaded it: that takes a restart");
    const twice = (await call("POST", "/api/packs/preview", { source: tinyDir })).body;
    ok(twice.canInstall === false && /already installed/.test(twice.problems.join(" ")), "a second preview of an installed pack says it is installed");

    // --- remove, with the CLI's guard ---
    write(path.join(root, ".swarm", "config.json"), JSON.stringify({ version: 6, packs: ["tiny-pack"] }));
    const guarded = await call("DELETE", "/api/packs/tiny-pack");
    same([guarded.status, guarded.body.enabled, /listed in "packs" of the config/.test(guarded.body.error), packsOf()], [409, true, true, ["tiny-pack"]], "a pack the config lists is not removed");
    write(path.join(root, ".swarm", "config.json"), JSON.stringify({ version: 6 }));
    const removed = await call("DELETE", "/api/packs/tiny-pack");
    same([removed.status, removed.body.ok, removed.body.restartNeeded, packsOf(), registry().includes("tinyPack")], [200, true, true, [], false], "once it is out of the config it is removed, and the registry rewritten");
    same([(await call("DELETE", "/api/packs/tiny-pack")).status, (await call("DELETE", "/api/packs/..%2Fengine")).status, fs.existsSync(path.join(clone, "engine", "cli.ts"))], [404, 400, true], "a pack that is not there, or a name that is not one, is refused");

    // --- the audit log ---
    // An entry is written when its response has gone out: wait for the last request's.
    for (let i = 0; i < 100 && !fs.readFileSync(path.join(root, ".swarm", "audit.log"), "utf8").includes('"../engine"'); i++) await new Promise((r) => setTimeout(r, 20));
    const audit = fs
      .readFileSync(path.join(root, ".swarm", "audit.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const of = (action: string) => audit.filter((e: any) => e.action === action);
    same(of("POST /api/packs/install").map((e: any) => [e.ok, e.status, e.target.name ?? null, e.target.kind ?? null]).filter((e) => e[0]), [[true, 200, "tiny-pack", "git"]], "the install is in the audit log, with the pack's name");
    ok(of("POST /api/packs/install").find((e: any) => e.ok).target.source.startsWith("file://"), "… and where it came from");
    ok(of("POST /api/packs/preview").length >= 4 && of("POST /api/packs/preview").some((e: any) => e.target.source === "https://127.0.0.1:1/x.git"), "every preview is logged with its source, without a URL's credentials");
    same(of("DELETE /api/packs/:name").map((e: any) => [e.target.name, e.status]), [["tiny-pack", 409], ["tiny-pack", 200], ["tiny-pack", 404], ["../engine", 400]], "removals are logged, refused ones too");
    ok(!fs.readFileSync(path.join(root, ".swarm", "audit.log"), "utf8").includes("s3cret-token"), "no credential is in the log");
  } catch (err) {
    console.error(`--- output of the server, last lines ---\n${output.split("\n").slice(-40).join("\n")}`);
    throw err;
  } finally {
    // The server this test started, by its own handle: nothing else is signalled.
    server.kill("SIGTERM");
    await until(() => server.exitCode !== null || server.signalCode !== null, "the server to stop", 10_000).catch(() => server.kill("SIGKILL"));
  }
}

// ---------------------------------------------------------------------------
// 4. Under the `dev` script of ui/server (what `npm start` runs)
// ---------------------------------------------------------------------------
/**
 * `npm start` runs the server with a watcher that restarts it when a file it
 * loaded changes. Installing rewrites packs/index.ts, which the server
 * loaded: were that watched, the server would be restarted in the middle of
 * the request — no answer, no audit entry, and the pack loaded at once. The
 * script leaves packs/ out of what it watches; this starts the server with
 * the script's own command line to see that.
 */
async function watched(): Promise<void> {
  const root = path.join(tmp, "watched-data");
  fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
  const dev = String(JSON.parse(fs.readFileSync(path.join(clone, "ui", "server", "package.json"), "utf8")).scripts.dev);
  // The command line as the shell would split it; `tsx` is the one of this checkout.
  const [bin, ...args] = (dev.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((a) => a.replace(/^(['"])(.*)\1$/, "$2"));
  same([bin, args[0]], ["tsx", "watch"], "the dev script of ui/server runs the server under a watcher");
  let port = await freePort();
  while ([7717, 5173, 7727, 5183].includes(port)) port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, ...dataDir(root), SWARM_PACK_STAGING_DIR: staging, PORT: String(port), HOST: "127.0.0.1" };
  delete env.SWARM_API;
  delete env.SWARM_RUN_ID;
  let output = "";
  const server: ChildProcess = spawn(path.join(REPO, "node_modules", ".bin", bin), args, { cwd: path.join(clone, "ui", "server"), env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout!.on("data", (d) => (output += d));
  server.stderr!.on("data", (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  let token = "";
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  /** Long enough for the watcher to have acted on a change (it waits a moment, then restarts). */
  const settled = async (): Promise<boolean> => {
    await sleep(1500);
    return !/Restarting|Rerunning/.test(output) && server.exitCode === null;
  };
  const cli = (...a: string[]) => spawnSync(path.join(REPO, "node_modules", ".bin", "tsx"), ["engine/cli.ts", "pack", ...a], { cwd: clone, env, encoding: "utf8" });
  try {
    await until(async () => {
      if (server.exitCode !== null) throw new Error(`the server exited:\n${output.slice(-3000)}`);
      if (!token) {
        const f = fs.readdirSync(path.join(root, ".swarm")).find((n) => /token/.test(n) && !n.endsWith(".tmp"));
        if (!f) return false;
        token = fs.readFileSync(path.join(root, ".swarm", f), "utf8").trim();
      }
      try {
        return (await fetch(`${base}/api/features`, { headers: { authorization: `Bearer ${token}` } })).ok;
      } catch {
        return false;
      }
    }, `the watched server on port ${port}`, 60_000);

    const preview = (await call("POST", "/api/packs/preview", { source: tinyDir })).body;
    same([preview.canInstall, preview.name], [true, "tiny-pack"], "watched: a preview");
    const done = await call("POST", "/api/packs/install", { id: preview.id });
    same([done.status, done.body?.ok, done.body?.name, done.body?.restartNeeded, done.body?.typecheck?.ok], [200, true, "tiny-pack", true, true], "watched: the install is answered — the registry it rewrote does not restart the server under it");
    ok(await settled(), "… and the server is not restarted afterwards either");
    const audit = () => fs.readFileSync(path.join(root, ".swarm", "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    same(audit().filter((e: any) => e.action === "POST /api/packs/install").map((e: any) => [e.ok, e.target.name]), [[true, "tiny-pack"]], "… so the install is in the audit log");
    const mods = (await call("GET", "/api/modules")).body;
    same([mods.modules.some((m: any) => m.id === "tinyNotes"), (await call("GET", "/api/packs")).body.packs.map((p: any) => p.name)], [false, ["tiny-pack"]], "… and the pack is installed but not loaded: that takes the restart the answer asks for");

    const removed = await call("DELETE", "/api/packs/tiny-pack");
    same([removed.status, removed.body?.ok, packsOf()], [200, true, []], "watched: a removal is answered");
    ok(await settled(), "… without a restart");
    same(audit().filter((e: any) => e.action === "DELETE /api/packs/:name").map((e: any) => [e.ok, e.target.name]), [[true, "tiny-pack"]], "… and is in the audit log");

    same([cli("add", tinyDir, "--no-typecheck").status, packsOf()], [0, ["tiny-pack"]], "watched: `pack add` beside the running server");
    ok((await settled()) && (await call("GET", "/api/features")).status === 200, "… leaves it running as it was");
    same([cli("remove", "tiny-pack").status, packsOf()], [0, []], "watched: `pack remove` beside the running server");
    ok((await settled()) && (await call("GET", "/api/features")).status === 200, "… too");
  } catch (err) {
    console.error(`--- output of the watched server, last lines ---\n${output.split("\n").slice(-40).join("\n")}`);
    throw err;
  } finally {
    // The watcher this test started, by its own handle (it stops the server it runs): nothing else is signalled.
    server.kill("SIGTERM");
    await until(() => server.exitCode !== null || server.signalCode !== null, "the watched server to stop", 10_000).catch(() => server.kill("SIGKILL"));
  }
}

routes()
  .then(watched)
  .then(() => {
    // A server stopped with a preview open leaves its copy: the next one removes it once it is old, and nothing else.
    const old = path.join(staging, "swarm-pack-old");
    const other = path.join(staging, "something-else");
    const fresh = path.join(staging, "swarm-pack-fresh");
    for (const d of [old, other, fresh]) fs.mkdirSync(path.join(d, "pack"), { recursive: true });
    const before = new Date(Date.now() - 2 * 3_600_000);
    for (const d of stagedLeft().map((n) => path.join(staging, n)).filter((d) => d !== fresh)) fs.utimesSync(d, before, before);
    fs.utimesSync(other, before, before);
    const swept = install.sweepStaleStaging(3_600_000, staging);
    ok(swept.includes("swarm-pack-old") && !fs.existsSync(old), "a fetched copy left by a stopped server is removed once it is old");
    same([stagedLeft(), fs.existsSync(other)], [["swarm-pack-fresh"], true], "… a recent one and a directory of another name are left alone");
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`pack-install: ok — ${checks} checks`);
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    console.error(`(sandbox kept at ${tmp})`);
    process.exit(1);
  });
