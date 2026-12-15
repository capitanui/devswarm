/**
 * The pack commands of the engine CLI.
 *
 *   npx tsx engine/cli.ts pack list
 *   npx tsx engine/cli.ts pack add <git URL | local folder> [--name <name>] [--no-typecheck]
 *   npx tsx engine/cli.ts pack remove <name> [--force]
 *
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

import { CHECKOUT, contentsLines, discardStaged, installStaged, listInstalled, nextSteps, packEnabledInConfig, removePack, stagePack, typecheckPack } from "./pack-install.js";

const USAGE = "usage: tsx engine/cli.ts pack <list | add <git URL | local folder> [--name <name>] [--no-typecheck] | remove <name> [--force]>";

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
      const state = p.linked ? "a symbolic link — not loaded" : packEnabledInConfig(p.name) ? "enabled" : "installed, not enabled";
      out(`${p.name}  [${state}${p.git ? ", a git clone" : ""}]  modules: ${p.modules.join(", ") || "none"}${p.description ? `\n    ${p.description}` : ""}`);
    }
    return 0;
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
