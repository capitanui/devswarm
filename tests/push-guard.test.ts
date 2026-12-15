/**
 * Push guard, harness-independent.
 *
 * Against a local bare repository — nothing leaves this machine:
 *   1. the `git` wrapper (scripts/push-guard/bin/git) first on PATH, as every
 *      swarm run gets it: plain force pushes, pushes to the default branch and
 *      --no-verify are refused inside a run; feature-branch pushes and
 *      --force-with-lease pass; everything is untouched outside a run;
 *   2. the pre-push hook installed into a repository (install.sh), without the
 *      wrapper;
 *   2b. the environment every run really gets (pushGuardEnv): the guard's
 *      hooks through git's own configuration, so it holds when the wrapper is
 *      not the `git` that runs — a login shell that reorders PATH (`bash -lc`,
 *      `zsh -lc`), git by absolute path — and for what never shows on the
 *      command line: an alias, a configured "+refspec". The repository's own
 *      hooks keep running;
 *   3. the Claude Code hook (scripts/guard-bash.sh) still blocks the same.
 *
 * Run: npm test.
 */
import assert from "node:assert/strict";
import { useDataDir } from "./data-dir.ts";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(HERE);
const GUARD = path.join(REPO, "scripts", "push-guard");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "push-guard-test-"));
// The engine modules resolve the state dir when they are imported: keep them off the real one.
useDataDir(path.join(tmp, "import-root"));

let checks = 0;
function same(actual: unknown, expected: unknown, what: string): void {
  checks++;
  try {
    assert.deepStrictEqual(actual, expected);
  } catch (err: any) {
    console.error(`FAIL ${what}\n${err.message}`);
    throw err;
  }
}
function ok(cond: unknown, what: string): void {
  checks++;
  if (!cond) {
    console.error(`FAIL ${what}`);
    throw new Error(what);
  }
}

/** Git isolated from the user's and the system's configuration (hooks path, signing, credential helpers…). */
const BASE_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  HOME: path.join(tmp, "home"),
  GIT_CONFIG_GLOBAL: path.join(tmp, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_TERMINAL_PROMPT: "0",
};
fs.mkdirSync(BASE_ENV.HOME!, { recursive: true });
fs.writeFileSync(BASE_ENV.GIT_CONFIG_GLOBAL!, "[init]\n\tdefaultBranch = main\n[protocol \"file\"]\n\tallow = always\n[advice]\n\tdetachedHead = false\n");

interface Result {
  code: number;
  out: string;
  err: string;
}
function exec(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): Result {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8", input });
  if (r.error) throw r.error;
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** The real git, no guard. */
const git = (cwd: string, ...args: string[]): string => {
  const r = exec("git", args, cwd, BASE_ENV);
  assert.equal(r.code, 0, `git ${args.join(" ")} failed: ${r.err}`);
  return r.out.trim();
};
/** `git` as a swarm run finds it: the wrapper first on PATH, SWARM_RUN_ID set. */
const RUN_ENV: NodeJS.ProcessEnv = { ...BASE_ENV, PATH: [path.join(GUARD, "bin"), BASE_ENV.PATH].join(path.delimiter), SWARM_RUN_ID: "run12345" };
const inRun = (cwd: string, args: string[], extra: NodeJS.ProcessEnv = {}): Result => exec("git", args, cwd, { ...RUN_ENV, ...extra });
/** The wrapper on PATH but no run (e.g. a shell that inherited the PATH). */
const outsideRun = (cwd: string, args: string[]): Result => {
  const { SWARM_RUN_ID: _id, ...env } = RUN_ENV;
  return exec("git", args, cwd, env);
};

const BLOCKED = /Blocked by the swarm push guard: /;

async function main(): Promise<void> {
  // A bare "remote" with main and a clone to work in.
  const origin = path.join(tmp, "origin.git");
  const work = path.join(tmp, "work");
  git(tmp, "init", "--bare", origin);
  git(tmp, "init", work);
  const commit = (dir: string, file: string, text: string, msg: string) => {
    fs.writeFileSync(path.join(dir, file), text);
    git(dir, "add", file);
    git(dir, "commit", "-m", msg);
  };
  commit(work, "a.txt", "one\n", "first");
  git(work, "remote", "add", "origin", origin);
  git(work, "push", "-u", "origin", "main");
  git(work, "remote", "set-head", "origin", "main");
  const remoteSha = (ref: string) => exec("git", ["rev-parse", "--verify", "--quiet", ref], origin, BASE_ENV).out.trim();
  const mainSha = remoteSha("refs/heads/main");
  ok(/^[0-9a-f]{40}$/.test(mainSha), "the bare repo has main");

  // --- 1. the wrapper, inside a run -------------------------------------------
  git(work, "checkout", "-b", "feature/x");
  commit(work, "b.txt", "feature\n", "feature work");
  let r = inRun(work, ["push", "-u", "origin", "feature/x"]);
  same(r.code, 0, `a feature branch push is allowed (${r.err.trim()})`);
  same(remoteSha("refs/heads/feature/x"), git(work, "rev-parse", "HEAD"), "…and it reached the remote");

  // Rewrite the branch: plain force is refused in every spelling, the lease form passes.
  git(work, "commit", "--amend", "-m", "feature work, amended");
  const amended = git(work, "rev-parse", "HEAD");
  const before = remoteSha("refs/heads/feature/x");
  const forceForms: string[][] = [
    ["push", "--force", "origin", "feature/x"],
    ["push", "-f", "origin", "feature/x"],
    ["push", "origin", "feature/x", "--force"],
    ["push", "-uf", "origin", "feature/x"],
    ["push", "origin", "+feature/x"],
    ["push", "origin", "+feature/x:feature/x"],
    ["push", "origin", "--", "+feature/x"],
    ["push", "--mirror", "origin"],
    ["push", "--force", "--force-with-lease", "origin", "feature/x"],
    ["-C", work, "push", "--force", "origin", "feature/x"],
    ["-c", "push.default=current", "push", "-f"],
    ["--no-pager", "push", "-f", "origin", "feature/x"],
  ];
  for (const args of forceForms) {
    r = inRun(work, args);
    same(r.code, 1, `refused: git ${args.join(" ")}`);
    ok(BLOCKED.test(r.err) && /force push without --force-with-lease/.test(r.err), `…with the reason (git ${args.join(" ")})`);
  }
  same(remoteSha("refs/heads/feature/x"), before, "no plain force push reached the remote");
  r = inRun(work, ["push", "origin", "feature/x"]);
  ok(r.code !== 0 && !BLOCKED.test(r.err), "a non-fast-forward push without force is rejected by git itself, not by the guard");
  r = inRun(work, ["push", "--force-with-lease", "origin", "feature/x"]);
  same(r.code, 0, `--force-with-lease is allowed (${r.err.trim()})`);
  same(remoteSha("refs/heads/feature/x"), amended, "…and rewrote the feature branch");
  git(work, "commit", "--amend", "-m", "feature work, amended twice");
  r = inRun(work, ["push", `--force-with-lease=feature/x:${amended}`, "--force-if-includes", "origin", "feature/x"]);
  same(r.code, 0, `--force-with-lease=<ref>:<expect> with --force-if-includes is allowed (${r.err.trim()})`);

  // The default branch: every way of naming it, and not naming it at all.
  git(work, "checkout", "main");
  commit(work, "c.txt", "on main\n", "a commit on main");
  const mainForms: string[][] = [
    ["push", "origin", "main"],
    ["push", "origin", "HEAD:main"],
    ["push", "origin", "feature/x:refs/heads/main"],
    ["push", "origin", "HEAD"], // the checked-out branch is main
    ["push"], // upstream is origin/main
    ["push", "origin"],
    ["push", "--force-with-lease", "origin", "main"],
    ["push", "origin", ":main"], // delete it
    ["push", "--delete", "origin", "main"],
    ["push", "--all", "origin"],
    ["-C", work, "push", "origin", "main"],
    ["push", "origin", "feature/x", "main"],
  ];
  for (const args of mainForms) {
    r = inRun(tmp === work ? work : work, args);
    same(r.code, 1, `refused: git ${args.join(" ")}`);
    ok(BLOCKED.test(r.err) && /push to the default branch 'main'/.test(r.err), `…with the reason (git ${args.join(" ")}): ${r.err.trim()}`);
  }
  same(remoteSha("refs/heads/main"), mainSha, "main on the remote never moved");
  same(remoteSha("refs/heads/feature/x"), git(work, "rev-parse", "feature/x"), "feature/x is where the last allowed push left it (the mixed push was refused as a whole)");

  r = inRun(work, ["push", "--no-verify", "origin", "feature/x"]);
  same(r.code, 1, "--no-verify is refused (it would skip the default-branch check)");
  ok(/--no-verify/.test(r.err), "…with the reason");

  // A default branch that is neither main nor master: from the remote's HEAD, or from the configured list.
  const origin2 = path.join(tmp, "origin2.git");
  const work2 = path.join(tmp, "work2");
  git(tmp, "init", "--bare", "--initial-branch=trunk", origin2);
  git(tmp, "init", "--initial-branch=trunk", work2);
  commit(work2, "a.txt", "one\n", "first");
  git(work2, "remote", "add", "origin", origin2);
  git(work2, "push", "-u", "origin", "trunk");
  git(work2, "branch", "develop");
  git(work2, "push", "origin", "develop");
  commit(work2, "b.txt", "two\n", "second");
  r = inRun(work2, ["push", "origin", "trunk"]);
  same(r.code, 0, "without origin/HEAD or a configured name, an unusual default branch is not known to the guard");
  git(work2, "remote", "set-head", "origin", "trunk");
  commit(work2, "c.txt", "three\n", "third");
  r = inRun(work2, ["push", "origin", "trunk"]);
  ok(r.code === 1 && /default branch 'trunk'/.test(r.err), "the remote's HEAD branch is protected");
  r = inRun(work2, ["push", "origin", "trunk:develop"]);
  same(r.code, 0, "another branch is not");
  commit(work2, "d.txt", "four\n", "fourth");
  r = inRun(work2, ["push", "origin", "trunk:develop"], { SWARM_PROTECTED_BRANCHES: "release,develop" });
  ok(r.code === 1 && /default branch 'develop'/.test(r.err), "branches named in SWARM_PROTECTED_BRANCHES (projects[].defaultBranch) are protected");

  // Other git commands pass straight through, exit codes included.
  same(inRun(work, ["rev-parse", "--abbrev-ref", "HEAD"]).out.trim(), "main", "other commands run as usual");
  same(inRun(work, ["-C", work, "status", "--porcelain"]).code, 0, "…with global options");
  same(inRun(work, ["rev-parse", "--verify", "--quiet", "no-such-ref"]).code, 1, "…and their exit code is kept");
  same(inRun(work, ["log", "-1", "--format=%s", "feature/x"]).out.trim(), "feature work, amended twice", "arguments are passed on unchanged");
  same(inRun(work, ["commit", "--allow-empty", "-m", "a message with push --force in it"]).code, 0, "a commit whose message mentions a force push is not a push");
  git(work, "reset", "--hard", "HEAD~1");

  // The repository's own pre-push hook still runs after the guard's.
  const hooks = path.join(work, ".git", "hooks");
  fs.mkdirSync(hooks, { recursive: true });
  const marker = path.join(tmp, "own-hook-ran");
  fs.writeFileSync(path.join(hooks, "pre-push"), `#!/bin/sh\ncat > "${marker}"\necho "$1" >> "${marker}"\nexit 0\n`, { mode: 0o755 });
  git(work, "checkout", "feature/x");
  commit(work, "e.txt", "more\n", "more feature work");
  r = inRun(work, ["push", "origin", "feature/x"]);
  same(r.code, 0, `push with a repository hook (${r.err.trim()})`);
  const seen = fs.readFileSync(marker, "utf8");
  ok(/refs\/heads\/feature\/x [0-9a-f]{40} refs\/heads\/feature\/x [0-9a-f]{40}/.test(seen) && /\norigin\n$/.test(seen), "the repository's own pre-push hook ran, with git's stdin and arguments");
  fs.writeFileSync(path.join(hooks, "pre-push"), "#!/bin/sh\necho 'own hook says no' >&2\nexit 7\n", { mode: 0o755 });
  commit(work, "f.txt", "more\n", "even more");
  r = inRun(work, ["push", "origin", "feature/x"]);
  ok(r.code !== 0 && /own hook says no/.test(r.err) && !BLOCKED.test(r.err), "a repository hook that refuses still stops the push");
  fs.rmSync(path.join(hooks, "pre-push"));

  // --- outside a run: untouched -------------------------------------------------
  git(work, "commit", "--amend", "-m", "even more, amended");
  r = outsideRun(work, ["push", "--force", "origin", "feature/x"]);
  same(r.code, 0, `outside a run a plain force push is the user's business (${r.err.trim()})`);
  git(work, "checkout", "main");
  r = outsideRun(work, ["push", "origin", "main"]);
  same(r.code, 0, `outside a run a push to main is allowed (${r.err.trim()})`);
  ok(remoteSha("refs/heads/main") !== mainSha, "…and it went through");

  // A PATH that holds only the wrapper: it says so instead of looping.
  const onlyBash = path.join(tmp, "only-bash");
  fs.mkdirSync(onlyBash);
  fs.symlinkSync(exec("sh", ["-c", "command -v bash"], tmp, { PATH: process.env.PATH }).out.trim(), path.join(onlyBash, "bash"));
  r = exec(path.join(GUARD, "bin", "git"), ["status"], work, { ...BASE_ENV, PATH: [path.join(GUARD, "bin"), onlyBash].join(path.delimiter) });
  ok(r.code === 127 && /no git found on PATH/.test(r.err), "the wrapper never calls itself");

  // --- 2. the hook installed into a repository, no wrapper -------------------------
  const work3 = path.join(tmp, "work3");
  git(tmp, "clone", origin, work3);
  r = exec("bash", [path.join(GUARD, "install.sh"), work3], tmp, BASE_ENV);
  same(r.code, 0, `install.sh (${r.err.trim()})`);
  ok(fs.existsSync(path.join(work3, ".git", "hooks", "pre-push")), "the hook is in the repository");
  same(exec("bash", [path.join(GUARD, "install.sh"), work3], tmp, BASE_ENV).code, 0, "installing twice is fine");
  commit(work3, "g.txt", "x\n", "on main in work3");
  const noWrapperRun = { ...BASE_ENV, SWARM_RUN_ID: "run999" };
  const mainNow = remoteSha("refs/heads/main");
  r = exec("git", ["push", "origin", "main"], work3, noWrapperRun);
  ok(r.code !== 0 && /push to the default branch 'main'/.test(r.err), "the installed hook refuses a push to main inside a run");
  r = exec("git", ["push"], work3, noWrapperRun);
  ok(r.code !== 0 && BLOCKED.test(r.err), "…also with no refspec");
  same(remoteSha("refs/heads/main"), mainNow, "main did not move");
  r = exec("git", ["push", "origin", "HEAD:refs/heads/feature/y"], work3, noWrapperRun);
  same(r.code, 0, `…and lets a feature branch through (${r.err.trim()})`);
  r = exec("git", ["push", "origin", "main"], work3, BASE_ENV);
  same(r.code, 0, `outside a run the installed hook does nothing (${r.err.trim()})`);
  // install.sh never replaces somebody else's hook.
  const work4 = path.join(tmp, "work4");
  git(tmp, "clone", origin, work4);
  fs.mkdirSync(path.join(work4, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(path.join(work4, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  r = exec("bash", [path.join(GUARD, "install.sh"), work4], tmp, BASE_ENV);
  ok(r.code === 1 && /not overwriting/.test(r.err), "install.sh refuses to overwrite an existing, different hook");
  same(fs.readFileSync(path.join(work4, ".git", "hooks", "pre-push"), "utf8"), "#!/bin/sh\nexit 0\n", "…and leaves it as it was");

  // --- 2b. the environment of a real run ------------------------------------------
  {
    const { pushGuardEnv, pushGuardBin, pushGuardHooks } = await import("../ui/server/runs.ts");
    const swarmDir = path.join(tmp, "swarm", ".swarm");
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(path.join(swarmDir, "config.json"), JSON.stringify({ version: 6, projects: [{ name: "app", defaultBranch: "release" }] }));
    // Exactly what RunRegistry.launch gives a run.
    const GUARD_ENV: NodeJS.ProcessEnv = { ...pushGuardEnv(swarmDir, REPO, BASE_ENV), SWARM_RUN_ID: "run777" };
    same(GUARD_ENV.PATH!.split(path.delimiter)[0], pushGuardBin(REPO), "a run's PATH starts with the wrapper");
    const realGit = exec("sh", ["-c", "command -v git"], tmp, BASE_ENV).out.trim();
    ok(path.isAbsolute(realGit) && !realGit.startsWith(GUARD), `the real git (${realGit})`);
    /** The real git by absolute path: the wrapper is not involved at all. */
    const bypass = (cwd: string, args: string[], env = GUARD_ENV): Result => exec(realGit, args, cwd, env);
    /** `git` as the run's shell finds it (the wrapper), with the run's whole environment. */
    const viaRun = (cwd: string, args: string[]): Result => exec("git", args, cwd, GUARD_ENV);

    const work5 = path.join(tmp, "work5");
    git(tmp, "clone", origin, work5);
    same(bypass(work5, ["config", "--get", "core.hooksPath"]).out.trim(), pushGuardHooks(REPO), "inside a run git's hooks path is the guard's, whichever git runs");
    commit(work5, "h.txt", "x\n", "on main in work5");
    const main5 = remoteSha("refs/heads/main");

    // The default branch, with the wrapper out of the picture.
    r = bypass(work5, ["push", "origin", "main"]);
    ok(r.code !== 0 && /push to the default branch 'main'/.test(r.err), `git by absolute path: a push to main is refused (${r.err.trim()})`);
    r = bypass(work5, ["push"]);
    ok(r.code !== 0 && BLOCKED.test(r.err), "…also with no refspec");
    r = bypass(work5, ["push", "origin", "HEAD:refs/heads/release"]);
    ok(r.code !== 0 && /default branch 'release'/.test(r.err), "…and to a configured default branch (projects[].defaultBranch)");

    // A login shell: on macOS /etc/profile runs path_helper, which puts the system directories before the wrapper.
    for (const shell of ["bash", "zsh"]) {
      if (exec("sh", ["-c", `command -v ${shell}`], tmp, BASE_ENV).code !== 0) {
        console.log(`(${shell} not installed: its login-shell check was skipped)`);
        continue;
      }
      const found = exec(shell, ["-lc", "command -v git"], work5, GUARD_ENV).out.trim();
      const wrapperFirst = found.startsWith(pushGuardBin(REPO));
      console.log(`(${shell} -lc finds git at ${found}${wrapperFirst ? "" : " — the wrapper is bypassed here; the hook is what holds"})`);
      r = exec(shell, ["-lc", "git push origin HEAD:main"], work5, GUARD_ENV);
      ok(r.code !== 0 && /push to the default branch 'main'/.test(r.err), `${shell} -lc: a push to main is refused whichever git the login shell finds (${r.err.trim()})`);
      r = exec(shell, ["-lc", "git push"], work5, GUARD_ENV);
      ok(r.code !== 0 && BLOCKED.test(r.err), `${shell} -lc: …also with no refspec`);
    }
    same(remoteSha("refs/heads/main"), main5, "main never moved");
    same(remoteSha("refs/heads/release"), "", "the configured default branch was not created");

    // Force pushes. Somebody else pushes to the feature branch after this checkout fetched it.
    git(work5, "checkout", "-b", "feature/z");
    commit(work5, "z.txt", "one\n", "z one");
    r = bypass(work5, ["push", "-u", "origin", "feature/z"]);
    same(r.code, 0, `a new feature branch is pushed (${r.err.trim()})`);
    const other = path.join(tmp, "other");
    git(tmp, "clone", origin, other);
    git(other, "checkout", "feature/z");
    commit(other, "theirs.txt", "theirs\n", "somebody else's commit");
    git(other, "push", "origin", "feature/z");
    const theirs = remoteSha("refs/heads/feature/z");
    git(work5, "commit", "--amend", "-m", "z one, rewritten");
    const UNFETCHED = /force push over commits this checkout has not fetched/;

    r = bypass(work5, ["push", "--force", "origin", "feature/z"]);
    ok(r.code !== 0 && UNFETCHED.test(r.err), `git by absolute path: a plain force push over unfetched commits is refused (${r.err.trim()})`);
    r = bypass(work5, ["push", "origin", "+feature/z"]);
    ok(r.code !== 0 && UNFETCHED.test(r.err), "…as a +refspec too");
    for (const shell of ["bash", "zsh"]) {
      if (exec("sh", ["-c", `command -v ${shell}`], tmp, BASE_ENV).code !== 0) continue;
      r = exec(shell, ["-lc", "git push --force origin feature/z"], work5, GUARD_ENV);
      ok(r.code !== 0 && BLOCKED.test(r.err), `${shell} -lc: a plain force push is refused (${r.err.trim()})`);
    }
    // An alias hides the force from the command line — from the wrapper and from the Claude hook alike.
    git(work5, "config", "alias.p", "push --force");
    r = viaRun(work5, ["p", "origin", "feature/z"]);
    ok(r.code !== 0 && UNFETCHED.test(r.err), `an alias for \`push --force\` is refused (${r.err.trim()})`);
    // So does a refspec configured for the remote.
    git(work5, "config", "remote.origin.push", "+refs/heads/feature/z:refs/heads/feature/z");
    r = viaRun(work5, ["push", "origin"]);
    ok(r.code !== 0 && UNFETCHED.test(r.err), `a configured "+refspec" is refused (${r.err.trim()})`);
    r = bypass(work5, ["push", "origin"]);
    ok(r.code !== 0 && UNFETCHED.test(r.err), "…with any git");
    // With that refspec configured git forces the update even under --force-with-lease (the lease is not checked): the guard is what stops it.
    r = viaRun(work5, ["push", "--force-with-lease", "origin", "feature/z"]);
    ok(r.code !== 0 && UNFETCHED.test(r.err), `…also when the command line says --force-with-lease (${r.err.trim()})`);
    same(remoteSha("refs/heads/feature/z"), theirs, "the other person's commit is still on the remote");
    git(work5, "config", "--unset", "remote.origin.push");
    git(work5, "config", "--unset", "alias.p");
    r = viaRun(work5, ["push", "--force-with-lease", "origin", "feature/z"]);
    ok(r.code !== 0 && !BLOCKED.test(r.err) && /stale info/.test(r.err), "a stale --force-with-lease is rejected by git itself");
    same(remoteSha("refs/heads/feature/z"), theirs, "…and nothing moved");

    // After fetching (and deciding what to do with the other commit) a rewrite is a leased one.
    git(work5, "fetch", "origin");
    git(work5, "rebase", "origin/feature/z");
    git(work5, "commit", "--amend", "-m", "theirs and mine, squashed differently");
    r = bypass(work5, ["push", "--force-with-lease", "origin", "feature/z"]);
    same(r.code, 0, `--force-with-lease after a fetch is allowed (${r.err.trim()})`);
    same(remoteSha("refs/heads/feature/z"), git(work5, "rev-parse", "HEAD"), "…and rewrote the feature branch");
    commit(work5, "z2.txt", "two\n", "z two");
    r = bypass(work5, ["push", "origin", "feature/z"]);
    same(r.code, 0, `a fast-forward push is allowed (${r.err.trim()})`);
    r = bypass(work5, ["push", "origin", ":feature/y"]);
    same(r.code, 0, `deleting a feature branch is not a rewrite (${r.err.trim()})`);
    // A rewrite through a URL has no remote-tracking ref to vouch for it.
    git(work5, "commit", "--amend", "-m", "z two, rewritten");
    r = bypass(work5, ["push", "--force", origin, "feature/z"]);
    ok(r.code !== 0 && UNFETCHED.test(r.err), "a forced rewrite through a bare URL (no remote-tracking ref) is refused");
    r = bypass(work5, ["push", "--force-with-lease", "origin", "feature/z"]);
    same(r.code, 0, `…through the remote, leased, it passes (${r.err.trim()})`);

    // The repository's own hooks are not switched off by the guard's hooks path.
    const hooks5 = path.join(work5, ".git", "hooks");
    fs.mkdirSync(hooks5, { recursive: true });
    const ran = path.join(tmp, "hooks-ran");
    const hook = (dir: string, name: string, body: string) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    hook(hooks5, "pre-commit", `echo pre-commit >> "${ran}"`);
    hook(hooks5, "commit-msg", `echo "commit-msg $(cat "$1")" >> "${ran}"\ngrep -q forbidden "$1" && { echo 'own commit-msg says no' >&2; exit 1; }\nexit 0`);
    hook(hooks5, "pre-push", `echo "pre-push $1" >> "${ran}"`);
    fs.writeFileSync(path.join(work5, "k.txt"), "k\n");
    same(bypass(work5, ["add", "k.txt"]).code, 0, "git add inside a run");
    r = bypass(work5, ["commit", "-m", "a forbidden word"]);
    ok(r.code !== 0 && /own commit-msg says no/.test(r.err), "the repository's commit-msg hook still decides");
    r = viaRun(work5, ["commit", "-m", "fine"]);
    same(r.code, 0, `…and lets a good message through (${r.err.trim()})`);
    r = viaRun(work5, ["push", "origin", "feature/z"]);
    same(r.code, 0, `push with the repository's hooks in place (${r.err.trim()})`);
    same(fs.readFileSync(ran, "utf8").trim().split("\n"), ["pre-commit", "commit-msg a forbidden word", "pre-commit", "commit-msg fine", "pre-push origin"], "the repository's own pre-commit, commit-msg and pre-push hooks ran, with their arguments");
    // A hooks path the repository configures itself (husky and the like) is the one handed over to.
    const husky = path.join(work5, ".hk");
    fs.mkdirSync(husky);
    hook(husky, "pre-push", `echo "husky pre-push" >> "${ran}"`);
    git(work5, "config", "core.hooksPath", ".hk");
    commit(work5, "l.txt", "l\n", "more");
    r = bypass(work5, ["push", "origin", "feature/z"]);
    same(r.code, 0, `push in a repository with its own core.hooksPath (${r.err.trim()})`);
    same(fs.readFileSync(ran, "utf8").trim().split("\n").pop(), "husky pre-push", "the repository's configured hooks directory is used, not .git/hooks");
    r = bypass(work5, ["push", "origin", "feature/z:main"]);
    ok(r.code !== 0 && /default branch 'main'/.test(r.err), "…and the guard still comes first");

    // Outside a run the same git configuration does nothing.
    const { SWARM_RUN_ID: _run, ...noRun } = GUARD_ENV;
    git(work5, "commit", "--amend", "-m", "more, rewritten");
    r = exec(realGit, ["push", "--force", "origin", "feature/z"], work5, noRun);
    same(r.code, 0, `without SWARM_RUN_ID the hooks only hand over (${r.err.trim()})`);
  }

  // --- 3. the Claude Code hook still works -------------------------------------------
  const claudeHook = (command: string, env: NodeJS.ProcessEnv = { SWARM_RUN_ID: "run1" }) =>
    exec("bash", [path.join(REPO, "scripts", "guard-bash.sh")], tmp, { PATH: process.env.PATH, ...env }, JSON.stringify({ tool_input: { command } }));
  if (exec("sh", ["-c", "command -v jq"], tmp, { PATH: process.env.PATH }).code === 0) {
    same(claudeHook("git push --force origin feature/x").code, 2, "Claude hook: plain force push blocked");
    same(claudeHook("cd repo && git -C wt push origin HEAD:main").code, 2, "Claude hook: push to main blocked");
    same(claudeHook("git push --force-with-lease origin feature/x").code, 0, "Claude hook: lease push allowed");
    same(claudeHook("git push origin feature/x").code, 0, "Claude hook: feature push allowed");
    same(claudeHook("git push --force origin main", {}).code, 0, "Claude hook: inactive outside a run");
  } else {
    console.log("(jq not installed: the Claude Code hook checks were skipped)");
  }
  const settings = JSON.parse(fs.readFileSync(path.join(REPO, ".claude", "settings.json"), "utf8"));
  ok(JSON.stringify(settings.hooks?.PreToolUse ?? []).includes("guard-bash.sh"), "the Claude Code hook is still registered in .claude/settings.json");

  console.log(`ok — ${checks} checks`);
}

main()
  .then(() => fs.rmSync(tmp, { recursive: true, force: true }))
  .catch((err: any) => {
    console.error(err?.stack ?? err);
    console.error(`(sandbox kept at ${tmp})`);
    process.exit(1);
  });
