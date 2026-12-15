/**
 * The data directory of a test.
 *
 * The engine reads its data directory (the one holding `.swarm/`) from
 * SWARM_DATA_DIR, and from SWARM_ROOT — the earlier name — only when that is
 * not set. A swarm that runs `npm test` (an agent it launched, a shell opened
 * from scripts/start.sh) has SWARM_DATA_DIR pointing at its live data, so a
 * test that set only SWARM_ROOT would write its fixtures there. Every test
 * therefore names its directory under both names, through this file, and
 * tests/isolation.test.ts fails on one that does not.
 *
 * No engine import here: some tests must set the directory before the engine
 * is loaded.
 */
export function dataDir(root: string): { SWARM_DATA_DIR: string; SWARM_ROOT: string } {
  return { SWARM_DATA_DIR: root, SWARM_ROOT: root };
}

/** Point this process (and what it starts with its own environment) at `root`. */
export function useDataDir(root: string): void {
  Object.assign(process.env, dataDir(root));
}

/** `env` without a data directory under either name: the child falls back to its working directory. */
export function withoutDataDir(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out.SWARM_DATA_DIR;
  delete out.SWARM_ROOT;
  return out;
}
