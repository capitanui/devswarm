/**
 * The example pack's test: the module's logic, its declaration, its config
 * block and its CLI. A pack test is a plain script that exits non-zero when
 * something is wrong; `npm test` runs it after the core tests
 * (scripts/run-pack-tests.ts), from the checkout the pack is installed in.
 *
 * Run it alone: npx tsx packs/hello-world/tests/greeting.test.ts
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A test names its own data directory before anything of the engine is loaded, so it can never touch a live one.
import { dataDir, useDataDir } from "../../../tests/data-dir.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACK_DIR = path.dirname(HERE);
const REPO = path.resolve(PACK_DIR, "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "greeting-test-"));
useDataDir(path.join(tmp, "import-root"));

const { DEFAULT_CONFIG, loadConfig, moduleEnabled, validateConfig } = await import("../../../engine/config.ts");
const { findAgent } = await import("../../../engine/agents.ts");
const { findModule, moduleUi } = await import("../../../engine/modules.ts");
const { cleanNote, composeGreeting, greetingSettings, NOTE_MAX } = await import("../engine/greeting.ts");

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  assert.deepStrictEqual(actual, expected, what);
}

// --- the logic ---------------------------------------------------------------
same(composeGreeting(greetingSettings()), "Hello, world!", "the default greeting");
same(composeGreeting(greetingSettings({ name: "Ada" })), "Hello, Ada!", "the name comes from the settings");
same(composeGreeting(greetingSettings({ name: "Ada", shout: true })), "HELLO, ADA!", "shout");
same(composeGreeting(greetingSettings({ name: "  " })), "Hello, world!", "an empty name falls back to the default");
same([cleanNote("  two\nlines  "), cleanNote("x".repeat(NOTE_MAX + 50)).length], ["two lines", NOTE_MAX], "a note is one line, at most the limit");

// --- the declaration -----------------------------------------------------------
const def = findModule("greeting");
same([def?.pack, def?.config?.path, def?.agents, def?.tabs?.map((t) => t.id)], ["hello-world", "greeting", ["greeter", "greeting-reviewer"], ["greeting"]], "the registry lists the module with its pack");
for (const rel of [def!.server!, ...Object.values(def!.clis ?? {})]) same(fs.existsSync(path.join(REPO, rel)), true, `${rel} exists`);

// --- on only with its switch AND its pack ------------------------------------------
const config = (packs: string[], enabled: boolean, greeting: unknown = { name: "Ada" }) => ({ ...structuredClone(DEFAULT_CONFIG), packs, modules: { ...DEFAULT_CONFIG.modules, greeting: { enabled } }, greeting }) as any;
same([moduleEnabled(config(["hello-world"], true), "greeting"), moduleEnabled(config([], true), "greeting"), moduleEnabled(config(["hello-world"], false), "greeting")], [true, false, false], "the module is on with its switch and its pack, and not otherwise");
same(moduleUi((id) => id === "greeting").tabs.map((t) => [t.id, t.label, t.pack]), [["greeting", "Greeting", "hello-world"]], "its tab is shown while it is on");
same([findAgent(REPO, config(["hello-world"], true), "greeter")?.id, findAgent(REPO, config(["hello-world"], false), "greeter")], ["greeter", null], "its agent has a definition to launch only while it is on");

// --- the config block is validated by the pack's schema fragment ---------------------------
same(validateConfig(config(["hello-world"], true)).problems, [], "a valid block");
same(validateConfig(config(["hello-world"], true, { name: 7, shout: "yes" })).problems, ['greeting.name: expected a string, got 7', 'greeting.shout: expected true or false, got "yes"'], "wrong types are reported by path");

// --- the CLI, on a data directory of its own ----------------------------------------------
const root = path.join(tmp, "data");
fs.mkdirSync(path.join(root, ".swarm"), { recursive: true });
fs.writeFileSync(path.join(root, ".swarm", "config.json"), JSON.stringify({ version: 3, packs: ["hello-world"], modules: { greeting: { enabled: true } }, greeting: { name: "Ada", shout: true } }));
same(loadConfig({ root }).packs, ["hello-world"], "the config loads");
const cli = (...args: string[]) => {
  const r = spawnSync(path.join(REPO, "node_modules", ".bin", "tsx"), [path.join(PACK_DIR, "engine", "greeting-cli.ts"), ...args], { cwd: REPO, env: { ...process.env, ...dataDir(root) }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
same(JSON.parse(cli("show").out), { greeting: "HELLO, ADA!", name: "Ada", note: null }, "show: the greeting from the config, no note yet");
const saved = cli("note", "Good to see you, Ada.", "--by", "greeter");
same([saved.code, JSON.parse(saved.out).text, JSON.parse(saved.out).by], [0, "Good to see you, Ada.", "greeter"], "note: saved");
same(JSON.parse(cli("show").out).note.text, "Good to see you, Ada.", "show: the note is there");
same(JSON.parse(fs.readFileSync(path.join(root, ".swarm", "greeting", "note.json"), "utf8")).by, "greeter", "… in the data directory");
same(cli("note", "   ").code, 1, "an empty note is refused");

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`greeting: ok — ${checks} checks`);
