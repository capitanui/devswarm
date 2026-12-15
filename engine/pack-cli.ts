/**
 * The pack commands of the engine CLI.
 *
 *   npx tsx engine/cli.ts pack list
 *   npx tsx engine/cli.ts pack new <name> [--no-typecheck]
 *   npx tsx engine/cli.ts pack add <git URL | local folder> [--name <name>] [--no-typecheck]
 *   npx tsx engine/cli.ts pack remove <name> [--force]
 *
 * `list` shows every pack found under packs/ — a directory there with a
 * pack.ts is found by itself, there is nothing to register — with whether the
 * config enables it, where it came from (shipped with the swarm, or installed
 * on this machine) and what it brings. `new` starts a pack of your own from a
 * copy of the demo pack, under names derived from <name> (engine/pack-new.ts).
 * `add` fetches the source (a folder is copied, a repository cloned with
 * `git clone --depth 1` — the clone keeps its .git), checks that it is a
 * pack, puts it at packs/<name>, rewrites packs/index.ts, compiles the pack
 * against the core and prints what it brings and what to do next. It enables
 * nothing. `remove` deletes packs/<name>; it refuses while the config lists
 * the pack, unless --force.
 *
 * A pack is code that runs inside the swarm server with your credentials.
 * Install one only from a source you trust: nothing here can check that.
 *
 * This file can also be run by itself (`npx tsx engine/pack-cli.ts …`), which
 * works when an installed pack is so broken that engine/cli.ts does not load
 * — the way to remove it.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CHECKOUT, contentsLines, describePack, discardStaged, installStaged, listInstalled, nextSteps, packEnabledInConfig, removePack, stagePack, typecheckPack, writeRegistry } from "./pack-install.js";
import { createPack, planNewPack, type Taken } from "./pack-new.js";

const USAGE = "usage: tsx engine/cli.ts pack <list | new <name> [--no-typecheck] | add <git URL | local folder> [--name <name>] [--no-typecheck] | remove <name> [--force]>";

/**
 * The ids the core itself has taken: its modules and the blocks of its config.
 * Read from the engine, which loads every pack's declaration with it — so when
 * a pack here is broken this answers nothing, and the copy is still checked
 * against what the files under packs/ and agents/ say.
 */
async function coreTaken(): Promise<Taken> {
  try {
    const [{ CORE_MODULES }, { DEFAULT_CONFIG }] = await Promise.all([import("./modules.js"), import("./config.js")]);
    return { modules: CORE_MODULES.map((m) => m.id), configBlocks: Object.keys(DEFAULT_CONFIG) };
  } catch {
    return {};
  }
}

export const TRUST_NOTICE = "A pack is code that runs inside the swarm with your credentials, from the moment it is installed (its declaration file is loaded even while the pack is switched off). Install it only from a source you trust; to read one first, clone it somewhere outside packs/.";

const out = (line = ""): void => void process.stdout.write(`${line}\n`);
const err = (line: string): void => void process.stderr.write(`${line}\n`);

/** Run one pack command. Returns the exit code. */
export async function runPackCli(args: string[], checkout: string = CHECKOUT): Promise<number> {
  const [sub, ...rest] = args;
  const flags = new Set(rest.filter((a) => a.startsWith("--") && a !== "--name"));
  const nameAt = rest.indexOf("--name");
  const name = nameAt >= 0 ? rest[nameAt + 1] : undefined;
  const positional = rest.filter((a, i) => !a.startsWith("--") && !(nameAt >= 0 && i === nameAt + 1));
  for (const f of flags) {
    if (!["--force", "--no-typecheck"].includes(f)) {
      err(`unknown option ${f}\n${USAGE}`);
      return 2;
    }
  }

  if (sub === "list") {
    const packs = listInstalled(checkout);
    if (!packs.length) out("no pack is installed (packs/ holds none)");
    for (const p of packs) {
      // Where it stands (the config), then where it came from, then what it brings.
      const state = p.linked ? "a symbolic link — not loaded" : `${packEnabledInConfig(p.name) ? "enabled" : "available, not enabled"} — ${p.origin}${p.git ? ", a git clone" : ""}`;
      out(`${p.name}  [${state}]  modules: ${p.modules.join(", ") || "none"}; agents: ${p.agents.join(", ") || "none"}${p.description ? `\n    ${p.description}` : ""}`);
    }
    if (packs.some((p) => !p.linked && !packEnabledInConfig(p.name))) out('\nA pack that is not enabled does nothing. Enable one under Settings → Modules → Packs, or list it in "packs" of .swarm/config.json, and restart.');
    return 0;
  }

  if (sub === "new") {
    if (positional.length !== 1 || nameAt >= 0 || flags.has("--force")) {
      err(USAGE);
      return 2;
    }
    const plan = planNewPack(positional[0], { checkout, taken: await coreTaken() });
    const made = createPack(plan, checkout);
    if (!made.ok) {
      err(`not created — ${positional[0]}:`);
      for (const p of made.problems) err(`  - ${p}`);
      return 1;
    }
    out(`created ${made.path}: a copy of the demo pack (packs/${plan.template}), ${made.files.length} files, under names of its own`);
    const width = Math.max(...plan.renames.map((r) => r.what.length));
    for (const r of plan.renames) out(`  ${r.what.padEnd(width)}  ${r.from} → ${r.to}`);
    const registry = writeRegistry(checkout);
    if (registry) err(`  ! ${made.path} is in place, but packs/index.ts could not be rewritten: ${registry}`);
    let code = 0;
    if (!flags.has("--no-typecheck")) {
      const checked = await typecheckPack(made.name, checkout);
      if (checked.ok) out(`typecheck against the core: ok (${checked.projects.join(", ")})`);
      else if (checked.problems.length) {
        // The copy does not compile under this name: a word of the demo's own code got in the way (its
        // payload has fields of its own, for instance). Nothing was there before, so nothing is left behind.
        const undone = removePack(made.name, { checkout, force: true });
        err(`not created — ${made.name}: the copy does not compile under this name (${checked.problems.length} problem(s)); a name that is also a word of the demo's own code, most likely — choose another name:`);
        for (const p of checked.problems.slice(0, 12)) err(`  ${p}`);
        if (checked.problems.length > 12) err(`  … and ${checked.problems.length - 12} more`);
        err(undone.ok ? `  ${made.path} was removed again` : `  ${made.path} could not be removed again: ${undone.problems.join("; ")}`);
        return 1;
      } else {
        code = 1;
        err(`typecheck against the core: ${checked.elsewhere} problem(s) in files outside the new pack — run \`npm run typecheck\` and \`npx tsc --noEmit -p ui/server\` to see them. ${made.path} is in place.`);
      }
    }
    const contents = describePack(path.join(checkout, made.path)).contents;
    const tests = made.files.filter((f) => /^tests\/.*\.test\.ts$/.test(f));
    out("");
    out("It is found by itself from now on (pack list, Settings → Modules → Packs after the next start), and it does nothing yet:");
    const steps = [
      ...nextSteps(made.name, contents),
      `Make it yours: it still does what the demo does. Replace the logic, the agents' prompts and the screen in ${made.path}/ (docs/PACKS.md goes through the files), and its README and pack.json with what the pack is for.`,
      `Test it: ${tests.length ? `npx tsx ${made.path}/${tests[0]}` : "npm run test:packs"} runs its own test, npm test everything.`,
      `Keep it: git ignores ${made.path}/ in this checkout. Make it a repository of its own (git init ${made.path}), or track it here by adding the line !/${made.path.split(path.sep).join("/")}/ to .gitignore.`,
    ];
    steps.forEach((step, i) => out(`${i + 1}. ${step}`));
    return code;
  }

  if (sub === "add") {
    if (positional.length !== 1 || (nameAt >= 0 && !name)) {
      err(USAGE);
      return 2;
    }
    const staged = await stagePack(positional[0], { checkout, name });
    if (staged.problems.length) {
      discardStaged(staged);
      err(`not installed — ${staged.shownSource}:`);
      for (const p of staged.problems) err(`  - ${p}`);
      return 1;
    }
    const contents = staged.contents;
    const notes = staged.notes;
    const how = staged.kind === "git" ? "cloned" : "copied";
    const done = installStaged(staged, checkout);
    if (!done.ok) {
      err(`not installed — ${staged.shownSource}:`);
      for (const p of done.problems) err(`  - ${p}`);
      return 1;
    }
    out(`installed ${done.path} (${how} from ${staged.shownSource})`);
    for (const p of done.problems) err(`  ! ${p}`);
    out("it brings:");
    for (const line of contentsLines(contents)) out(line);
    for (const n of notes) out(`  note: ${n}`);
    let code = 0;
    if (!flags.has("--no-typecheck")) {
      const checked = await typecheckPack(done.name, checkout);
      if (checked.ok) out(`typecheck against the core: ok (${checked.projects.join(", ")})`);
      else {
        code = 1;
        err(`typecheck against the core: ${checked.problems.length} problem(s) in the pack${checked.elsewhere ? `, ${checked.elsewhere} elsewhere` : ""} — it is installed, but it will not build or start like this:`);
        for (const p of checked.problems.slice(0, 40)) err(`  ${p}`);
        if (checked.problems.length > 40) err(`  … and ${checked.problems.length - 40} more (npm run typecheck)`);
        if (checked.elsewhere && !checked.problems.length) err("  the errors are in files outside the pack: run `npm run typecheck` and `npx tsc --noEmit -p ui/server` to see them");
        err(`  remove it again with: npx tsx engine/cli.ts pack remove ${done.name}`);
      }
    }
    out("");
    out(TRUST_NOTICE);
    nextSteps(done.name, contents).forEach((step, i) => out(`${i + 1}. ${step}`));
    return code;
  }

  if (sub === "remove") {
    if (positional.length !== 1) {
      err(USAGE);
      return 2;
    }
    const removed = removePack(positional[0], { checkout, force: flags.has("--force") });
    if (!removed.ok) {
      err(`not removed — ${positional[0]}:`);
      for (const p of removed.problems) err(`  - ${p}`);
      return 1;
    }
    out(`removed packs/${removed.name}`);
    for (const p of removed.problems) err(`  ! ${p}`);
    if (removed.wasShipped) out(`it ships with the swarm, so git now shows its files as deleted: \`git checkout -- packs/${removed.name}\` brings it back (a pack that is not enabled does nothing — there is no need to remove it)`);
    if (removed.wasEnabled) out(`it is still listed in "packs" of the config: take it out (Settings → Modules → Packs), or the config will say the pack is not installed`);
    out("Restart the swarm: what the pack brought is loaded until then.");
    return 0;
  }

  err(USAGE);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPackCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      err(`pack: ${e?.stack ?? e}`);
      process.exit(1);
    },
  );
}
