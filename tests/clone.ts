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
 * Packs are not part of the tree (`packs/` is ignored apart from its README),
 * so a clone has none — whatever this checkout has installed. `freshClone`
 * can install some into the clone, the documented way: a copy of the pack's
 * directory under `packs/<name>/`. The registry of the clone (packs/index.ts)
 * is not written here: whatever needs it writes it, as in a real clone.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** What the repository's .gitignore leaves out, for a tree without git history. */
const IGNORED_DIRS = new Set(["node_modules", "dist", ".vite", ".git", ".swarm", "logs"]);
const IGNORED_PATHS = new Set([".claude/agents", ".claude/commands", "slack/.env"]);
/** Under packs/ only the README is part of the tree. */
const ignoredPack = (rel: string): boolean => /^packs\//.test(rel) && rel !== "packs/README.md";
const ignoredFile = (name: string): boolean => name === ".DS_Store" || name.endsWith(".tsbuildinfo") || name.endsWith(".local");

function walk(repo: string, dir = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(repo, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (IGNORED_PATHS.has(rel) || ignoredPack(rel)) continue;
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
  if (!hasGitHistory(repo)) return walk(repo).sort();
  const r = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files failed in ${repo}: ${r.stderr}`);
  return r.stdout
    .split("\0")
    .filter((f) => f && fs.existsSync(path.join(repo, f)))
    .sort();
}

/** The directories under packs/ (each is one pack). */
export function packDirs(repo: string): string[] {
  const dir = path.join(repo, "packs");
  return fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
}

/** The example pack this repository ships (examples/packs/<name>/): the tests that need a pack install it into a clone. */
export const EXAMPLE_PACK = "hello-world";
export const examplePackDir = (repo: string): string => path.join(repo, "examples", "packs", EXAMPLE_PACK);

export interface CloneOptions {
  /** Packs to install into the clone: name → the directory to copy to `packs/<name>/`. */
  packs?: Record<string, string>;
  /** Write the clone's pack registry (packs/index.ts) right away, for a caller that loads the engine without going through a script that does. */
  registry?: boolean;
}

/**
 * Copy the committed tree of `repo` to `dest` (which must not exist) and link
 * the installed dependencies. Returns the files of the tree that were copied.
 */
export function freshClone(repo: string, dest: string, opts: CloneOptions = {}): string[] {
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists`);
  const files = treeFiles(repo);
  for (const f of files) {
    const to = path.join(dest, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(repo, f), to);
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
