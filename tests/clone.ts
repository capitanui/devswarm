/**
 * The committed tree of this checkout, and a fresh clone of it for a test.
 *
 * `treeFiles` lists what a `git clone` of this repository would contain once
 * the working tree is committed: the tracked files plus the new ones git does
 * not ignore (`git ls-files -co --exclude-standard`), without those deleted
 * in the working tree. So a test sees the change it is run on before that
 * change is committed, and nothing a clone would not have: no `.swarm/`, no
 * rendered agent files, no `node_modules`, no build output.
 *
 * Where there is no git history (the copy tests/no-pack-build.test.ts makes)
 * the tree is walked instead, leaving out what the repository's .gitignore
 * leaves out.
 *
 * `freshClone` copies that tree to a new directory. Dependencies cannot be
 * installed there (the tests run without a package registry), so the three
 * `node_modules` directories are links to this checkout's — the one thing a
 * real clone gets from `npm install` instead.
 *
 * Of `packs/` the tree has the README and the demo pack that ships with the
 * swarm (`packs/hello-world/`, listed back in by .gitignore); every other
 * pack is ignored, so a clone has the demo pack and no other — whatever this
 * checkout has installed. `freshClone` can install more into the clone, the
 * documented way: a copy of the pack's directory under `packs/<name>/`; and
 * it can leave the shipped packs out (`noPacks`), for a test that starts from
 * an empty packs folder. The registry of the clone (packs/index.ts) is not
 * written here: whatever needs it writes it, as in a real clone.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { shippedPackNames } from "../engine/pack-install.ts";

/** What the repository's .gitignore leaves out, for a tree without git history. */
const IGNORED_DIRS = new Set(["node_modules", "dist", ".vite", ".git", ".swarm", "logs"]);
const IGNORED_PATHS = new Set([".claude/agents", ".claude/commands", "slack/.env"]);
/** Under packs/ the README and the packs .gitignore lists back in (`!/packs/<name>/`) are part of the tree, and nothing else. */
const ignoredPack = (repo: string, rel: string): boolean => {
  const m = /^packs\/([^/]+)/.exec(rel);
  return !!m && rel !== "packs/README.md" && !shippedPackNames(repo).includes(m[1]);
};
/**
 * Packs of one organisation that a branch kept for it tracks (`"private": true` in their pack.json). The tree these
 * tests reason about is the one that is published: such a pack is not part of it, and neither is its .gitignore line.
 */
export function privatePackNames(repo: string): string[] {
  return shippedPackNames(repo).filter((name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(repo, "packs", name, "pack.json"), "utf8")).private === true;
    } catch {
      return false;
    }
  });
}
const withoutPrivatePacks = (repo: string, files: string[]): string[] => {
  const priv = privatePackNames(repo);
  return priv.length ? files.filter((f) => !priv.some((name) => f.startsWith(`packs/${name}/`))) : files;
};
/** The .gitignore of the published tree: without the lines that track a private pack. */
export function publicGitignore(repo: string, text: string): string {
  const priv = privatePackNames(repo);
  return priv.length ? text.split("\n").filter((line) => !priv.some((name) => line === `!/packs/${name}/`) && !/^# Internal branch only:/.test(line)).join("\n") : text;
}

const ignoredFile = (name: string): boolean => name === ".DS_Store" || name.endsWith(".tsbuildinfo") || name.endsWith(".local");

function walk(repo: string, dir = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(repo, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (IGNORED_PATHS.has(rel) || ignoredPack(repo, rel)) continue;
    if (e.isDirectory()) {
      if (!IGNORED_DIRS.has(e.name)) out.push(...walk(repo, rel));
    } else if (e.isFile() && !ignoredFile(e.name)) out.push(rel);
  }
  return out;
}

/** Whether the tree comes from git (false: walked, in a copy without history). */
export function hasGitHistory(repo: string): boolean {
  return fs.existsSync(path.join(repo, ".git"));
}

/** The files of the committed tree, relative to `repo`, with `/` separators, sorted. */
export function treeFiles(repo: string): string[] {
  if (!hasGitHistory(repo)) return withoutPrivatePacks(repo, walk(repo)).sort();
  const r = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files failed in ${repo}: ${r.stderr}`);
  return withoutPrivatePacks(
    repo,
    r.stdout.split("\0").filter((f) => f && fs.existsSync(path.join(repo, f))),
  ).sort();
}

/** The directories under packs/ (each is one pack). */
export function packDirs(repo: string): string[] {
  const dir = path.join(repo, "packs");
  return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
}

/** The demo pack this repository ships (packs/<name>/): part of every clone, found there by itself, enabled nowhere. */
export const EXAMPLE_PACK = "hello-world";
export const examplePackDir = (repo: string): string => path.join(repo, "packs", EXAMPLE_PACK);
/**
 * A copy of the demo pack to install from, for a test that needs a pack as a source (`pack add <folder>`): the one
 * in the packs folder — or, in a copy of the tree made without packs (tests/no-pack-build.test.ts), the copy that
 * test keeps outside the tree and names in SWARM_DEMO_PACK_SOURCE.
 */
export const demoPackSource = (repo: string): string => (demoPackHere(repo) ? examplePackDir(repo) : process.env.SWARM_DEMO_PACK_SOURCE?.trim() || examplePackDir(repo));
/** Whether the demo pack is in the packs folder of `repo` (it is in every clone; a copy made without packs has none). */
export const demoPackHere = (repo: string): boolean => fs.existsSync(path.join(examplePackDir(repo), "pack.ts"));
/** … and is the only pack there, as in a clone: no other pack was installed beside it. */
export const onlyDemoPack = (repo: string): boolean => demoPackHere(repo) && packDirs(repo).filter((n) => fs.existsSync(path.join(repo, "packs", n, "pack.ts"))).join() === EXAMPLE_PACK;
/** The files of the tree under packs/ that are not the demo pack's: the README, and nothing else. */
export const packFilesBesidesDemo = (files: string[]): string[] => files.filter((f) => f.startsWith("packs/") && !f.startsWith(`packs/${EXAMPLE_PACK}/`));

export interface CloneOptions {
  /** Packs to install into the clone: name → the directory to copy to `packs/<name>/`. */
  packs?: Record<string, string>;
  /** Leave out the packs the tree ships (the demo pack): the clone's packs folder then holds the README only. */
  noPacks?: boolean;
  /** Write the clone's pack registry (packs/index.ts) right away, for a caller that loads the engine without going through a script that does. */
  registry?: boolean;
}

/**
 * Copy the committed tree of `repo` to `dest` (which must not exist) and link
 * the installed dependencies. Returns the files of the tree that were copied.
 */
export function freshClone(repo: string, dest: string, opts: CloneOptions = {}): string[] {
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists`);
  const files = treeFiles(repo).filter((f) => !opts.noPacks || !f.startsWith("packs/") || f === "packs/README.md");
  for (const f of files) {
    const to = path.join(dest, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (f === ".gitignore") fs.writeFileSync(to, publicGitignore(repo, fs.readFileSync(path.join(repo, f), "utf8")));
    else fs.copyFileSync(path.join(repo, f), to);
    // Executable bits travel with a clone.
    fs.chmodSync(to, fs.statSync(path.join(repo, f)).mode & 0o777);
  }
  for (const dir of ["", "ui/server", "ui/client"]) {
    const from = path.join(repo, dir, "node_modules");
    if (fs.existsSync(from)) fs.symlinkSync(fs.realpathSync(from), path.join(dest, dir, "node_modules"), "dir");
  }
  for (const [name, from] of Object.entries(opts.packs ?? {})) {
    fs.cpSync(from, path.join(dest, "packs", name), { recursive: true, filter: (src) => ![".git", "node_modules", ".DS_Store"].includes(path.basename(src)) });
  }
  if (opts.registry) {
    const r = spawnSync(path.join(repo, "node_modules", ".bin", "tsx"), ["scripts/gen-pack-registry.ts"], { cwd: dest, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`writing the pack registry in ${dest} failed: ${r.stderr}`);
  }
  return files;
}
