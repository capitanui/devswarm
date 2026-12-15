/**
 * Engine CLI of the pull-request list (module `myPullRequests`).
 *
 * Deterministic: reads/writes `.swarm/prs/` only. No network — the
 * `my-prs-sync` and `pr-doctor` agents fetch from the code host (through a connector) and
 * write through this CLI.
 *
 * Usage (cwd = repo root):  npx tsx engine/prs-cli.ts <cmd> [args]
 *
 *   prs                         Print the snapshot {syncedAt, syncRequestedAt, prs}.
 *   pr <PR_ID>                  Print one PR ("owner/repo#123"). Exit 1 if unknown.
 *   request-sync                Mark a full sync as requested (UI "Refresh").
 *   sync                        stdin {prs:[...]} — the COMPLETE list: open PRs plus
 *                               recently closed/merged ones (each with `state`).
 *                               Replaces the snapshot (anything not listed drops out),
 *                               derives issueKey/featureKey/localPath, stamps
 *                               syncedAt and clears syncRequestedAt.
 *   upsert-pr                   stdin one partial PullRequest with `id`; merges it
 *                               into the snapshot (used after an action).
 *   upsert-prs [--status]       stdin an ARRAY of partial PullRequests; merges them
 *                               all in one write. --status stamps statusAt (the
 *                               lightweight status poll). Unknown ids are skipped.
 *   request <PR_ID> <kind> [--instruction "..."]
 *                               Queue an action (kind: update-branch|rebase|
 *                               fix-checks|address-review|close|instruct). Prints
 *                               {action, created}; created=false when an identical
 *                               action is already queued/running.
 *   actions [--pr <PR_ID>] [--status <s>]
 *                               List actions, newest first.
 *   action <ID>                 Print one action.
 *   start-action <ID> [--log <file>]
 *                               queued -> running. Refuses any other status, so
 *                               two doctor runs can't both take the same action.
 *   finish-action <ID>          stdin {status: done|failed|needs_you, result, pushed?}.
 */
import {
  ACTION_KINDS,
  getAction,
  listActions,
  parseIssueKey,
  parsePrId,
  readSnapshot,
  requestAction,
  saveAction,
  writeSnapshot,
  type ActionKind,
  type PrAction,
  type PullRequest,
} from "./prs.js";
import { listFeatures, nowIso, repoRegistry } from "./state.js";

function fail(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonInput<T>(raw: string, what: string): T {
  const trimmed = raw.trim();
  if (!trimmed) fail(`expected JSON ${what} on stdin, got nothing`);
  try {
    return JSON.parse(trimmed) as T;
  } catch (err: any) {
    return fail(`invalid JSON ${what} on stdin: ${err?.message ?? err}`);
  }
}

function parseFlags(args: string[]): { flags: Record<string, string>; positionals: string[] } {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[a.slice(2)] = next;
        i++;
      } else {
        flags[a.slice(2)] = "true";
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

// ---------------------------------------------------------------------------
// Derived fields
// ---------------------------------------------------------------------------

/** Fill issueKey / featureKey / localPath from local knowledge. */
async function enricher(): Promise<(pr: PullRequest) => PullRequest> {
  const repoPaths = new Map<string, string>();
  for (const r of repoRegistry()) {
    if (r.githubRepo && r.path) repoPaths.set(r.githubRepo.toLowerCase(), r.path);
  }
  const featureByPr = new Map<string, string>();
  for (const f of await listFeatures()) {
    for (const w of f.work) if (w.prUrl) featureByPr.set(w.prUrl.replace(/\/$/, ""), f.key);
  }
  return (pr) => ({
    ...pr,
    issueKey: pr.issueKey ?? parseIssueKey(pr.title, pr.headRef),
    featureKey: featureByPr.get(pr.url.replace(/\/$/, "")) ?? pr.featureKey,
    localPath: repoPaths.get(`${pr.owner}/${pr.repo}`.toLowerCase()) ?? pr.localPath,
  });
}

function validatePr(raw: any): PullRequest {
  if (!raw || typeof raw !== "object") fail("PR must be an object");
  const parsed = typeof raw.id === "string" ? parsePrId(raw.id) : null;
  if (!parsed) fail(`PR needs id "owner/repo#number", got ${JSON.stringify(raw.id)}`);
  if (typeof raw.title !== "string" || typeof raw.url !== "string") {
    fail(`PR ${raw.id} needs title and url`);
  }
  if (raw.state !== undefined && !["open", "closed", "merged"].includes(raw.state)) {
    fail(`PR ${raw.id} has bad state '${raw.state}' (expected open|closed|merged)`);
  }
  return {
    state: "open",
    draft: false,
    mergeState: "unknown",
    checks: { state: "none", total: 0, passed: 0, failing: [] },
    review: { decision: "none" },
    ...raw,
    ...parsed,
    refreshedAt: nowIso(),
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdPr(id: string | undefined): Promise<void> {
  if (!id) fail("usage: pr <owner/repo#number>");
  const pr = (await readSnapshot()).prs.find((p) => p.id === id);
  if (!pr) fail(`PR not found: ${id}`);
  printJson(pr);
}

async function cmdRequestSync(): Promise<void> {
  const snap = await readSnapshot();
  snap.syncRequestedAt = nowIso();
  await writeSnapshot(snap);
  printJson({ ok: true, syncRequestedAt: snap.syncRequestedAt });
}

async function cmdSync(): Promise<void> {
  const input = parseJsonInput<{ prs: unknown[] }>(await readStdin(), "object");
  if (!input || !Array.isArray(input.prs)) fail("sync expects {prs:[...]} on stdin");
  const enrich = await enricher();
  const before = new Set((await readSnapshot()).prs.map((p) => p.id));
  const prs = input.prs.map((p) => enrich(validatePr(p)));
  const after = new Set(prs.map((p) => p.id));
  await writeSnapshot({ syncedAt: nowIso(), prs });
  printJson({
    synced: prs.length,
    added: prs.filter((p) => !before.has(p.id)).map((p) => p.id),
    dropped: [...before].filter((id) => !after.has(id)),
  });
}

/**
 * What a known pull request keeps when it is reported again. The size belongs to a head commit: a new head
 * reported without one makes it unknown (a size limit of an automation rule then fails rather than passing on
 * the numbers of an earlier commit).
 */
function carried(prev: PullRequest, item: any): PullRequest {
  const moved = typeof item?.headSha === "string" && !!prev.headSha && item.headSha !== prev.headSha;
  if (!moved || item.additions !== undefined || item.deletions !== undefined) return prev;
  const { additions: _a, deletions: _d, changedFiles: _c, ...unsized } = prev;
  void _a, void _d, void _c;
  return unsized as PullRequest;
}

async function cmdUpsertPr(): Promise<void> {
  const raw = parseJsonInput<any>(await readStdin(), "object");
  const snap = await readSnapshot();
  const idx = snap.prs.findIndex((p) => p.id === raw?.id);
  const merged = validatePr(idx >= 0 ? { ...carried(snap.prs[idx], raw), ...raw } : raw);
  const pr = (await enricher())(merged);
  if (idx >= 0) snap.prs[idx] = pr;
  else snap.prs.push(pr);
  await writeSnapshot(snap);
  printJson(pr);
}

async function cmdUpsertPrs(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  const raw = parseJsonInput<any[]>(await readStdin(), "array");
  if (!Array.isArray(raw)) fail("upsert-prs expects a JSON array on stdin");
  const snap = await readSnapshot();
  const enrich = await enricher();
  const updated: string[] = [];
  const skipped: string[] = [];
  for (const item of raw) {
    const idx = snap.prs.findIndex((p) => p.id === item?.id);
    // The status poll only refreshes known PRs; new ones arrive with the full sync.
    if (idx < 0) {
      skipped.push(String(item?.id));
      continue;
    }
    const prev = snap.prs[idx];
    // Nested objects merge so a partial `review: {decision}` keeps reviewers/threads.
    snap.prs[idx] = enrich(
      validatePr({
        ...carried(prev, item),
        ...item,
        review: { ...prev.review, ...(item.review ?? {}) },
        checks: item.checks ?? prev.checks,
      }),
    );
    updated.push(item.id);
  }
  if (flags.status === "true") snap.statusAt = nowIso();
  await writeSnapshot(snap);
  printJson({ updated, skipped });
}

async function cmdRequest(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const [id, kind] = positionals;
  if (!id || !kind) fail('usage: request <owner/repo#number> <kind> [--instruction "..."]');
  if (!parsePrId(id)) fail(`bad PR id: ${id}`);
  if (!(ACTION_KINDS as readonly string[]).includes(kind)) {
    fail(`unknown kind: ${kind} (expected ${ACTION_KINDS.join("|")})`);
  }
  const instruction = flags.instruction;
  if (kind === "instruct" && !instruction?.trim()) fail("instruct needs --instruction");
  const pr = (await readSnapshot()).prs.find((p) => p.id === id);
  if (!pr) fail(`PR not found: ${id}`);
  if ((pr.state ?? "open") !== "open") fail(`refused: ${id} is ${pr.state}`);
  printJson(await requestAction(id, kind as ActionKind, instruction));
}

async function cmdActions(args: string[]): Promise<void> {
  const { flags } = parseFlags(args);
  printJson(
    (await listActions()).filter(
      (a) => (!flags.pr || a.prId === flags.pr) && (!flags.status || a.status === flags.status),
    ),
  );
}

async function loadAction(id: string | undefined): Promise<PrAction> {
  if (!id) fail("missing action id");
  const a = await getAction(id);
  if (!a) fail(`action not found: ${id}`);
  return a;
}

async function cmdStartAction(args: string[]): Promise<void> {
  const { flags, positionals } = parseFlags(args);
  const a = await loadAction(positionals[0]);
  if (a.status !== "queued") fail(`refused: action ${a.id} is ${a.status}, not queued`);
  a.status = "running";
  a.startedAt = nowIso();
  if (flags.log) a.logFile = flags.log;
  await saveAction(a);
  printJson(a);
}

async function cmdFinishAction(id: string | undefined): Promise<void> {
  const a = await loadAction(id);
  const input = parseJsonInput<Partial<PrAction>>(await readStdin(), "object");
  const status = input.status;
  if (status !== "done" && status !== "failed" && status !== "needs_you") {
    fail("finish-action needs status done|failed|needs_you");
  }
  a.status = status;
  a.result = input.result ?? a.result;
  if (Array.isArray(input.pushed)) a.pushed = input.pushed;
  a.finishedAt = nowIso();
  await saveAction(a);
  printJson(a);
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case "prs":
      return printJson(await readSnapshot());
    case "pr":
      return cmdPr(args[0]);
    case "request-sync":
      return cmdRequestSync();
    case "sync":
      return cmdSync();
    case "upsert-pr":
      return cmdUpsertPr();
    case "upsert-prs":
      return cmdUpsertPrs(args);
    case "request":
      return cmdRequest(args);
    case "actions":
      return cmdActions(args);
    case "action":
      return printJson(await loadAction(args[0]));
    case "start-action":
      return cmdStartAction(args);
    case "finish-action":
      return cmdFinishAction(args[0]);
    case undefined:
      fail("usage: tsx engine/prs-cli.ts <prs|pr|request-sync|sync|upsert-pr|upsert-prs|request|actions|action|start-action|finish-action> [args]");
    default:
      fail(`unknown command: ${cmd}`);
  }
}

main().catch((err) => {
  process.stderr.write(`prs engine error: ${err?.stack ?? err}\n`);
  process.exit(1);
});
