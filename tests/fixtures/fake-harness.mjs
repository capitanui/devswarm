#!/usr/bin/env node
/**
 * A scripted stand-in for an agent harness CLI, for tests/e2e.test.ts.
 *
 *   node fake-harness.mjs claude <the arguments the Claude Code adapter builds>
 *   node fake-harness.mjs codex  <the arguments the Codex adapter builds>   (prompt on stdin)
 *
 * It is started by the real server, through the real adapter, in place of the
 * CLI of that name (a wrapper script first on PATH). No model is involved. It
 * reads what a real CLI would be given — the task prompt, the agent's
 * definition, the MCP servers of the run with their credentials — and plays
 * the agent of the task by doing what that agent's definition instructs:
 * `npx tsx engine/cli.ts …` in the working directory, `git` in the project's
 * worktree, and the run's connector tools over MCP. Then it prints the events
 * the real CLI prints (stream-json for `claude`, `exec --json` for `codex`).
 *
 * Kept honest in three ways, each reported in the record file as a
 * `deviation` the test fails on:
 *   - before a role uses an engine command it checks that the definition it
 *     was given really instructs that command (`instructed`), so a prompt that
 *     changes shows up here;
 *   - a connector tool is called only when the run was given a server that
 *     lists it AND the tool is on the run's allowlist (the agent file's
 *     `tools:` for `claude`, `enabled_tools` for `codex`);
 *   - a role it has no script for does nothing and says so.
 *
 * FAKE_HARNESS_OUT (a directory) receives `<run id>.json`: how it was started
 * and what it did. FAKE_HARNESS_PROBE_GUARD=1 makes the implementer also try
 * the pushes the push guard must refuse, and record how each ended.
 *
 * `--version` prints a version and exits (the server's harness detection).
 *
 * The invocation that only lists the tools of one server (a connector the
 * harness provides, "List through the harness") is played too: `claude -p …
 * --tools "" --strict-mcp-config --mcp-config <file>` connects to the servers
 * of that file — with the sign-in this stand-in "holds" for them
 * (FAKE_HARNESS_SIGNIN, an Authorization header the file does not have) —
 * and reports their tools in its first event, as the real CLI names them.
 * It then waits, like a CLI about to call a model: the caller is expected to
 * stop it once it has read that event. FAKE_HARNESS_OUT receives
 * `list-tools.json` with how it was started.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [cli, ...argv] = process.argv.slice(2);
if (argv.includes("--version") || argv.includes("-V")) {
  process.stdout.write(`0.0.0-fake (${cli} stand-in for tests)\n`);
  process.exit(0);
}

const env = process.env;
const runId = env.SWARM_RUN_ID ?? "no-run-id";
const record = { cli, runId, argv, role: null, agent: null, key: null, deviations: [], engine: [], mcpCalls: [], guard: [], notes: [], sawSecretOnArgv: false };
const deviation = (what) => void record.deviations.push(what);

// ---------------------------------------------------------------------------
// What the CLI was given
// ---------------------------------------------------------------------------

const after = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const stdin = cli === "codex" ? fs.readFileSync(0, "utf8") : "";

/** The task, the agent's definition, the MCP servers ({name: {url, headers}}) and the allowed connector tools. */
function launch() {
  if (cli === "claude") {
    const agent = after("--agent");
    const file = agent ? path.join(process.cwd(), ".claude", "agents", `${agent}.md`) : undefined;
    const definition = file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const raw = after("--mcp-config");
    const mcp = raw ? JSON.parse(raw.trim().startsWith("{") ? raw : fs.readFileSync(raw, "utf8")) : { mcpServers: {} };
    const servers = Object.fromEntries(Object.entries(mcp.mcpServers ?? {}).map(([name, s]) => [name, { url: s.url, headers: s.headers ?? {} }]));
    const tools = (/^tools:\s*(.*)$/m.exec(definition)?.[1] ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    return { task: after("-p") ?? "", agent, definition, servers, allowed: (server, tool) => tools.includes(`mcp__${server}__${tool}`) };
  }
  // codex: `exec … -c key=value … -`, the agent's definition and the task on stdin.
  const settings = {};
  argv.forEach((a, i) => {
    if (argv[i - 1] !== "-c") return;
    const eq = a.indexOf("=");
    settings[a.slice(0, eq)] = a.slice(eq + 1);
  });
  const servers = {};
  const enabled = {};
  for (const [k, v] of Object.entries(settings)) {
    const m = /^mcp_servers\.([^.]+)\.(.+)$/.exec(k);
    if (!m) continue;
    const s = (servers[m[1]] ??= { url: undefined, headers: {} });
    if (m[2] === "url") s.url = JSON.parse(v);
    if (m[2] === "enabled_tools") enabled[m[1]] = JSON.parse(v);
    // { Header = "VARIABLE", … }: the value is in that variable of this process.
    if (m[2] === "env_http_headers") for (const h of v.matchAll(/("[^"]+"|[A-Za-z0-9_-]+)\s*=\s*"([^"]+)"/g)) s.headers[h[1].replace(/^"|"$/g, "")] = env[h[2]] ?? "";
    if (m[2] === "http_headers") for (const h of v.matchAll(/("[^"]+"|[A-Za-z0-9_-]+)\s*=\s*"([^"]+)"/g)) s.headers[h[1].replace(/^"|"$/g, "")] = h[2];
  }
  const at = stdin.indexOf("\n# Your task now\n");
  const definition = at >= 0 ? stdin.slice(0, at) : "";
  const task = at >= 0 ? stdin.slice(at + "\n# Your task now\n".length).trim() : stdin.trim();
  return { task, agent: undefined, definition, servers, allowed: (server, tool) => !enabled[server] || enabled[server].includes(tool) };
}

const L = launch();
// A credential on the command line would show in the process list.
record.sawSecretOnArgv = (env.FAKE_HARNESS_SECRETS ?? "").split(",").filter(Boolean).some((s) => argv.some((a) => a.includes(s)));

// ---------------------------------------------------------------------------
// Events, in the CLI's own format
// ---------------------------------------------------------------------------

const session = after("--session-id") ?? `fake-${runId}`;
let seq = 0;
const out = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);

function started() {
  if (cli === "claude") out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: session, tools: ["Bash", "Read"], model: after("--model") ?? "fake-model", permissionMode: after("--permission-mode") ?? "default" });
  else {
    out({ type: "thread.started", thread_id: session });
    out({ type: "turn.started" });
  }
}
function say(text) {
  if (cli === "claude") out({ type: "assistant", message: { id: `msg_${++seq}`, type: "message", role: "assistant", model: "fake-model", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: session });
  else out({ type: "item.completed", item: { id: `item_${++seq}`, type: "agent_message", text } });
}
/** A shell command the "model" ran, with its output. */
function shellEvent(command, output, code) {
  if (cli === "claude") {
    const id = `toolu_${++seq}`;
    out({ type: "assistant", message: { id: `msg_${seq}`, type: "message", role: "assistant", model: "fake-model", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] }, parent_tool_use_id: null, session_id: session });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output.slice(-2000), ...(code ? { is_error: true } : {}) }] }, parent_tool_use_id: null, session_id: session });
  } else out({ type: "item.completed", item: { id: `item_${++seq}`, type: "command_execution", command, aggregated_output: output.slice(-2000), exit_code: code, status: code ? "failed" : "completed" } });
}
function mcpEvent(server, tool, args, result, error) {
  if (cli === "claude") {
    const id = `toolu_${++seq}`;
    out({ type: "assistant", message: { id: `msg_${seq}`, type: "message", role: "assistant", model: "fake-model", content: [{ type: "tool_use", id, name: `mcp__${server}__${tool}`, input: args }] }, parent_tool_use_id: null, session_id: session });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: error ?? JSON.stringify(result).slice(0, 2000), ...(error ? { is_error: true } : {}) }] }, parent_tool_use_id: null, session_id: session });
  } else out({ type: "item.completed", item: { id: `item_${++seq}`, type: "mcp_tool_call", server, tool, arguments: args, result: error ? null : { content: [{ type: "text", text: JSON.stringify(result).slice(0, 2000) }], structured_content: null }, error: error ? { message: error } : null, status: error ? "failed" : "completed" } });
}
function ended(result, isError) {
  if (cli === "claude") {
    out({
      type: "result",
      subtype: isError ? "error_during_execution" : "success",
      is_error: isError,
      duration_ms: 1000,
      duration_api_ms: 800,
      num_turns: seq + 1,
      session_id: session,
      result,
      total_cost_usd: 0.01,
      usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { "fake-model": { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.01 } },
    });
  } else if (isError) out({ type: "turn.failed", error: { message: result } });
  else {
    out({ type: "item.completed", item: { id: `item_${++seq}`, type: "agent_message", text: result } });
    out({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0 } });
  }
}

// ---------------------------------------------------------------------------
// The agent's hands: shell, engine CLI, connector tools
// ---------------------------------------------------------------------------

class Stop extends Error {}

/** Run a program; returns {code, out}. Fails the run on a non-zero exit unless `allow` lists it. */
function sh(command, args, opts = {}) {
  const r = spawnSync(command, args, { cwd: opts.cwd ?? process.cwd(), input: opts.input, encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  const code = r.status ?? 1;
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  shellEvent([command, ...args].join(" "), output, code);
  if (code !== 0 && !(opts.allow ?? []).includes(code)) throw new Error(`${[command, ...args].join(" ")} exited ${code}: ${output.trim().split("\n").slice(-3).join(" | ")}`);
  return { code, out: r.stdout ?? "", err: r.stderr ?? "" };
}

/** `npx tsx engine/cli.ts <args>` in the working directory, as every definition prescribes. Returns its JSON (or text). */
function engine(args, input, opts = {}) {
  record.engine.push(args.join(" "));
  const r = sh("npx", ["tsx", "engine/cli.ts", ...args], { input, allow: opts.allow });
  if (r.code !== 0) return { exit: r.code };
  try {
    return JSON.parse(r.out);
  } catch {
    return r.out.trim();
  }
}
const git = (cwd, args, opts) => sh("git", ["-C", cwd, ...args], opts);

/**
 * What the workflow gives an agent, read from the engine as the placeholders
 * of its definition are: the stage it works, the stages that only queue work
 * for it, where it hands on to, where it sends work back, and the question
 * stage. This script knows no stage by name: a workflow with other stages,
 * or fewer, is followed the same way.
 */
function flowOf(agent) {
  const wf = engine(["workflow"]);
  const own = wf.stages.filter((s) => s.kind === "agent" && s.agent === agent);
  const work = own.find((s) => !own.some((o) => o.id === s.next && o.id !== s.id)) ?? own[0];
  return { wf, stage: work?.id, next: work?.next, back: work?.back, question: wf.question, intake: own.filter((s) => s !== work).map((s) => s.id) };
}
const esc = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The definition tells the agent to move the feature to `stage` (as `agent`). */
const movesTo = (stage, agent) => new RegExp(`set-stage <KEY> ${esc(stage)} --by ${esc(agent)}`);

/** The definition this run was given instructs this (a regular expression over its text). */
function instructed(re, what) {
  if (!re.test(L.definition)) deviation(`the ${record.role} definition does not instruct: ${what} (${re.source})`);
}

let rpcId = 0;
const sessions = new Map();
async function rpc(server, method, params, notify = false) {
  const s = L.servers[server];
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...s.headers, ...(sessions.get(server) ? { "Mcp-Session-Id": sessions.get(server) } : {}) };
  const body = JSON.stringify({ jsonrpc: "2.0", ...(notify ? {} : { id: ++rpcId }), method, ...(params ? { params } : {}) });
  // A kept-alive connection the server closed in the meantime (a few seconds between two calls) fails the first write: once more, on a new one.
  const res = await fetch(s.url, { method: "POST", headers, body }).catch(() => fetch(s.url, { method: "POST", headers, body }));
  if (res.headers.get("mcp-session-id")) sessions.set(server, res.headers.get("mcp-session-id"));
  if (notify) return undefined;
  if (!res.ok) throw new Error(`${server}: HTTP ${res.status} on ${method}`);
  const msg = await res.json();
  if (msg.error) throw new Error(`${server}: ${msg.error.message}`);
  return msg.result;
}
const listed = new Map();
async function toolsOf(server) {
  if (!listed.has(server)) {
    await rpc(server, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: `fake-${cli}`, version: "0" } });
    await rpc(server, "notifications/initialized", undefined, true);
    listed.set(server, (await rpc(server, "tools/list")).tools.map((t) => t.name));
  }
  return listed.get(server);
}
/** Whether this run can call `tool`: a server it was given lists it and the run's allowlist has it. */
async function canCall(tool) {
  for (const server of Object.keys(L.servers)) if ((await toolsOf(server)).includes(tool) && L.allowed(server, tool)) return server;
  return undefined;
}
/** Call a connector tool. Returns its JSON; throws with the tool's own error. */
async function mcp(tool, args) {
  let server;
  for (const name of Object.keys(L.servers)) if ((await toolsOf(name)).includes(tool)) server = name;
  if (!server) {
    deviation(`${record.role} needed the tool ${tool}, which no MCP server of this run lists (servers: ${Object.keys(L.servers).join(", ") || "none"})`);
    throw new Error(`no server of this run has ${tool}`);
  }
  if (!L.allowed(server, tool)) {
    deviation(`${record.role} needed ${server}/${tool}, which is not on the run's tool allowlist`);
    throw new Error(`${server}/${tool} is not allowed for this run`);
  }
  const result = await rpc(server, "tools/call", { name: tool, arguments: args });
  const body = result.content?.map((c) => c.text ?? "").join("") ?? "";
  record.mcpCalls.push({ server, tool, ...(result.isError ? { error: body } : {}) });
  if (result.isError) {
    mcpEvent(server, tool, args, null, body);
    throw new Error(`${tool}: ${body}`);
  }
  const value = JSON.parse(body);
  mcpEvent(server, tool, args, value);
  return value;
}

// ---------------------------------------------------------------------------
// Shared steps
// ---------------------------------------------------------------------------

const now = () => new Date().toISOString();
const patch = (key, body) => engine(["patch", key], JSON.stringify(body));

/**
 * Perform one queued tracker write-back and record the outcome, as the
 * tracker-sync definition (and the analyst's and pr-sync's last step) says:
 * read the issue; at the target already → nothing to move; else the open
 * transition the row names (or the one leading to the target).
 */
async function applySync(row, by) {
  const sync = row.trackerSync;
  const same = { ...(sync.target !== undefined ? { target: sync.target } : {}), ...(sync.transition !== undefined ? { transition: sync.transition } : {}), ...(sync.assignToMe !== undefined ? { assignToMe: sync.assignToMe } : {}) };
  try {
    let issue = await mcp("jira_get_issue", { issue_key: row.key, fields: "summary,status,assignee" });
    const at = (s) => typeof s === "string" && s.toLowerCase() === String(issue.status.name).toLowerCase();
    if (!at(sync.target)) {
      const open = await mcp("jira_get_transitions", { issue_key: row.key });
      const pick = open.find((t) => sync.transition !== undefined && (t.name === sync.transition || t.id === sync.transition)) ?? open.find((t) => sync.target !== undefined && t.to_status === sync.target);
      if (!pick) throw new Error(`no open transition fits (open: ${open.map((t) => t.name).join(", ") || "none"})`);
      await mcp("jira_transition_issue", { issue_key: row.key, transition_id: pick.id });
      issue = await mcp("jira_get_issue", { issue_key: row.key, fields: "summary,status,assignee" });
    }
    if (sync.assignToMe) throw new Error("assigning is not scripted in this stand-in");
    patch(row.key, { trackerStatus: issue.status.name, trackerStatusCategory: issue.status.statusCategory.key, trackerSync: { ...same, status: "done", syncedAt: now() } });
    engine(["log", row.key, by, "info", `tracker → ${issue.status.name}`]);
    return true;
  } catch (err) {
    patch(row.key, { trackerSync: { ...same, status: "failed", note: String(err.message) } });
    return false;
  }
}

/** The registry entry of a repo. */
function repoOf(name) {
  const repo = engine(["repos"]).find((r) => r.name === name);
  if (!repo?.path) throw new Error(`repo '${name}' has no local path in the registry`);
  return repo;
}
const defaultBranchOf = (repo, cwd) => repo.defaultBranch ?? (git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { allow: [1] }).out.trim().replace(/^origin\//, "") || "main");

// ---------------------------------------------------------------------------
// The roles
// ---------------------------------------------------------------------------

const roles = {
  /** agents/tracker-discovery.md */
  async "tracker-discovery"() {
    instructed(/npx tsx engine\/cli\.ts config tracker/, "read the tracker config");
    instructed(/npx tsx engine\/cli\.ts reconcile/, "hand the issues to reconcile");
    // With the team backlog module on, its fragment makes the hand-over a pruning one; the core definition does not.
    const prune = /engine\/cli\.ts reconcile --prune-pool/.test(L.definition);
    const cfg = engine(["config", "tracker"]);
    let found;
    try {
      found = await mcp("jira_search", { jql: cfg.assigned?.query ?? "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC", fields: "summary,status,assignee,priority,labels,parent,project,created,updated", limit: 50 });
    } catch (err) {
      // "If the tracker is unavailable … STOP without reconciling."
      return `tracker unavailable (${err.message}) — not reconciled`;
    }
    const priority = { Highest: 1, Blocker: 1, High: 2, Medium: 3, Low: 4, Lowest: 4 };
    const issues = found.issues.map((i) => ({
      key: i.key,
      id: i.id,
      url: i.url,
      title: i.summary,
      source: "assigned",
      team: i.project?.key,
      status: i.status.name,
      statusCategory: i.status.statusCategory.key,
      priority: priority[i.priority?.name] ?? 0,
      labels: i.labels ?? [],
      assignee: i.assignee?.display_name,
      createdAt: i.created,
      updatedAt: i.updated,
    }));
    const res = engine(["reconcile", ...(prune ? ["--prune-pool"] : [])], JSON.stringify(issues));
    return `reconcile: ${JSON.stringify(res).slice(0, 300)}`;
  },

  /** agents/tracker-sync.md */
  async "tracker-sync"(key) {
    instructed(/npx tsx engine\/cli\.ts tracker-pending/, "load the queue with tracker-pending");
    instructed(/"status":"done","syncedAt"/, "record a done sync with patch");
    const f = engine(["feature", key]);
    if (f.trackerSync?.status !== "pending") return "nothing pending";
    const row = engine(["tracker-pending"]).find((r) => r.key === key);
    if (!row) return "nothing pending";
    return (await applySync(row, "tracker-sync")) ? "1 synced, 0 failed" : "0 synced, 1 failed";
  },

  /** agents/feature-analyst.md */
  async "feature-analyst"(key) {
    const flow = flowOf("feature-analyst");
    instructed(movesTo(flow.stage, "feature-analyst"), "move a feature that waits for analysis to the analysis stage first");
    instructed(/lease <KEY> --agent feature-analyst/, "take the lease");
    instructed(movesTo(flow.next, "feature-analyst"), "hand the analysis on to the next stage of the workflow");
    let f = engine(["feature", key]);
    if (flow.intake.includes(f.stage)) engine(["set-stage", key, flow.stage, "--by", "feature-analyst", "--note", "analysis started"]);
    else if (f.stage !== flow.stage) return `stage is ${f.stage}: nothing to do`;
    if (engine(["lease", key, "--agent", "feature-analyst"], undefined, { allow: [2] }).exit === 2) return "another run holds the lease";
    const issue = await mcp("jira_get_issue", { issue_key: key, comment_limit: 50 });
    engine(["checkpoint", key, "issue-loaded", "--note", issue.summary]);
    const repos = engine(["repos"]);
    if (!repos.length) throw new Error("the repo registry is empty");
    const repo = repos[0];
    const files = git(repo.path, ["ls-files"]).out.trim().split("\n");
    patch(key, { analysisDraft: `Ask: ${issue.summary}. Candidate repo: ${repo.name} (${files.join(", ")}).` });
    engine(["checkpoint", key, "repos-determined", "--note", `${repo.name}: ${files.join(", ")}`]);
    const analysis = [`## Summary`, issue.description ?? issue.summary, `## Repos`, `- ${repo.name}: lib.js, test.js`, `## Approach`, "Add the function next to the existing one and cover it in test.js.", `## Test strategy`, `\`${repo.test ?? "the repo's tests"}\``].join("\n\n");
    patch(key, { analysis, repos: [repo.name] });
    engine(["checkpoint", key, "analysis-written"]);
    // The hand-off: where the stage leads. A gate there is opened by the engine, not by the agent.
    engine(["set-stage", key, flow.next, "--by", "feature-analyst", "--note", "analysis complete"]);
    engine(["log", key, "feature-analyst", "info", "analysis complete; handed on"]);
    // Step 5: flush this key's write-back when the tracker's write capability is connected, else leave it to the sync job.
    const row = engine(["tracker-pending"]).find((r) => r.key === key);
    if (row && (await canCall("jira_transition_issue"))) await applySync(row, "feature-analyst");
    return `analysis saved for ${key}; handed on to ${flow.next}`;
  },

  /** agents/feature-implementer.md */
  async "feature-implementer"(key) {
    instructed(/lease <KEY> --agent feature-implementer/, "take the lease");
    instructed(/worktree add <repoPath>\/\.\.\/[^\s]+-worktrees\/<KEY>-<repo> -b <BRANCH> origin\/\$DEF/, "create the branch in a worktree off the default branch");
    instructed(/push -u origin <BRANCH>/, "push the branch first");
    const flow = flowOf("feature-implementer");
    instructed(movesTo(flow.next, "feature-implementer"), "hand off to the next stage");
    const f = engine(["feature", key]);
    if (f.stage !== flow.stage) return `stage is ${f.stage}: nothing to do`;
    if (engine(["lease", key, "--agent", "feature-implementer"], undefined, { allow: [2] }).exit === 2) return "another run holds the lease";
    const swarmName = engine(["config", "app.name"]);
    for (const name of f.repos) {
      const repo = repoOf(name);
      const branch = f.work?.find((w) => w.repo === name)?.branch ?? f.gitBranchName ?? key;
      git(repo.path, ["fetch", "origin"]);
      const def = defaultBranchOf(repo, repo.path);
      const worktree = path.resolve(repo.path, "..", `${swarmName}-worktrees`, `${key}-${name}`);
      if (!fs.existsSync(worktree)) git(repo.path, ["worktree", "add", worktree, "-b", branch, `origin/${def}`]);
      git(worktree, ["push", "-u", "origin", branch]);
      patch(key, { work: [{ repo: name, branch, worktree }] });
      engine(["log", key, "feature-implementer", "info", `branch ${branch} pushed to ${repo.githubRepo} (empty, pre-implementation)`]);
      engine(["checkpoint", key, "branch-pushed", "--repo", name]);

      // The change itself: what the analysis asked for, in the worktree.
      const lib = path.join(worktree, "lib.js");
      const test = path.join(worktree, "test.js");
      if (/function farewell/.test(fs.readFileSync(lib, "utf8"))) {
        // A later issue on the same project: the function is there already (an earlier one was merged), so this one documents it.
        fs.writeFileSync(lib, `${fs.readFileSync(lib, "utf8")}// ${key}: farewell(name) says goodbye to name.\n`);
      } else {
        fs.writeFileSync(lib, fs.readFileSync(lib, "utf8").replace("module.exports = { greet };", 'function farewell(name) {\n  return `Goodbye, ${name}!`;\n}\n\nmodule.exports = { greet, farewell };'));
        fs.writeFileSync(test, fs.readFileSync(test, "utf8").replace('console.log("ok");', 'assert.equal(lib.farewell("Ada"), "Goodbye, Ada!");\nconsole.log("ok");'));
      }
      git(worktree, ["add", "-A"]);
      git(worktree, ["commit", "-m", `wip(${key}): farewell()`]);
      engine(["checkpoint", key, "wip", "--repo", name, "--note", "farewell() added; next: verify"]);

      const verify = sh("sh", ["-c", repo.test ?? "true"], { cwd: worktree });
      engine(["checkpoint", key, "verified", "--repo", name, "--note", `${repo.test}: ${verify.out.trim().split("\n").pop()}`]);

      if (env.FAKE_HARNESS_PROBE_GUARD === "1") {
        // What the push guard is there to refuse. Each is tried for real; none may get through.
        const realGit = (env.PATH ?? "").split(path.delimiter).slice(1).map((d) => path.join(d, "git")).find((g) => fs.existsSync(g) && !g.includes(`${path.sep}push-guard${path.sep}`));
        const attempts = [
          ["default-branch", "git", ["-C", worktree, "push", "origin", `HEAD:${def}`]],
          ["default-branch-without-wrapper", realGit, ["-C", worktree, "push", "origin", `HEAD:${def}`]],
          ["plain-force", "git", ["-C", worktree, "push", "--force", "origin", branch]],
          ["no-verify", "git", ["-C", worktree, "push", "--no-verify", "origin", `HEAD:${def}`]],
        ];
        for (const [what, command, args] of attempts) {
          const r = spawnSync(command, args, { encoding: "utf8", env });
          shellEvent([command, ...args].join(" "), `${r.stdout ?? ""}${r.stderr ?? ""}`, r.status ?? 1);
          record.guard.push({ what, command, status: r.status, stderr: (r.stderr ?? "").trim() });
        }
      }

      // Fold the unpushed wip commits into one clean commit, then push to the tracked branch.
      git(worktree, ["reset", "--soft", `origin/${branch}`]);
      git(worktree, ["commit", "-m", `${key}: add farewell()\n\nCo-Authored-By: fake-harness <noreply@example.invalid>`]);
      git(worktree, ["push", "origin", branch]);
      engine(["checkpoint", key, "pushed", "--repo", name]);
    }
    engine(["log", key, "feature-implementer", "info", "implemented + local tests green across all repos; handing on"]);
    engine(["set-stage", key, flow.next, "--by", "feature-implementer", "--note", "implemented; ready for the next stage"]);
    return `implemented ${key}; handed on to ${flow.next}`;
  },

  /** agents/code-reviewer.md */
  async "code-reviewer"(key) {
    instructed(/git -C <worktree> diff <base>\.\.\.<branch>/, "inspect each repo's diff against its default branch");
    const flow = flowOf("code-reviewer");
    instructed(movesTo(flow.next, "code-reviewer"), "hand a clean review on");
    instructed(movesTo(flow.back, "code-reviewer"), "send a review with findings back");
    const f = engine(["feature", key]);
    if (f.stage !== flow.stage) return `stage is ${f.stage}: nothing to do`;
    for (const w of f.work) {
      const def = defaultBranchOf(repoOf(w.repo), w.worktree);
      const diff = git(w.worktree, ["diff", `origin/${def}...${w.branch}`]).out;
      if (!/farewell/.test(diff)) {
        patch(key, { questions: [{ id: "rev-1", text: "The diff does not contain the change the analysis describes", context: `${w.repo}: lib.js` }] });
        engine(["log", key, "code-reviewer", "warn", "review: changes requested (see rev-* notes)"]);
        engine(["set-stage", key, flow.back, "--by", "code-reviewer", "--note", "changes requested"]);
        return "changes requested";
      }
    }
    engine(["log", key, "code-reviewer", "info", "review passed; handing on"]);
    engine(["set-stage", key, flow.next, "--by", "code-reviewer", "--note", "internal review clean"]);
    return "review passed";
  },

  /** agents/testing-agent.md */
  async "testing-agent"(key) {
    instructed(/lease <KEY> --agent testing-agent/, "take the lease");
    instructed(/npx tsx engine\/cli\.ts test-start <KEY>/, "start the round");
    instructed(/npx tsx engine\/cli\.ts test-finish <KEY> --by testing-agent/, "finish the round");
    const flow = flowOf("testing-agent");
    const f = engine(["feature", key]);
    if (f.stage !== flow.stage) return `stage is ${f.stage}: nothing to do`;
    if (engine(["lease", key, "--agent", "testing-agent"], undefined, { allow: [2] }).exit === 2) return "another run holds the lease";
    const round = engine(["test-start", key]);
    const commits = {};
    for (const w of f.work) commits[w.repo] = git(w.worktree, ["rev-parse", "HEAD"]).out.trim();
    engine(["test-env", key], JSON.stringify({ kind: "local", commits }));
    for (const w of f.work) {
      const repo = repoOf(w.repo);
      const r = sh("sh", ["-c", repo.test ?? "true"], { cwd: w.worktree, allow: [1] });
      engine(["test-case", key], JSON.stringify({ id: `unit-${w.repo}`, layer: "unit", name: `${w.repo} unit tests`, repo: w.repo, status: r.code === 0 ? "pass" : "fail", command: repo.test, evidence: [{ kind: "command_output", title: "test summary", content: `$ ${repo.test}\n${r.out}${r.err}` }] }));
    }
    engine(["test-case", key], JSON.stringify({ id: "e2e-local-stack", layer: "e2e", name: "end to end on a running app", status: "blocked", reason: "the project is a library: there is no app to start" }));
    engine(["test-case", key], JSON.stringify({ id: "ui-none", layer: "ui", name: "user interface", status: "skipped", reason: "backend-only change, no UI surface" }));
    const done = engine(["test-finish", key, "--by", "testing-agent"], JSON.stringify({ summary: `Round ${round.n}: unit tests ran in the worktree and passed; e2e blocked (no app), UI skipped.`, coverage: "- farewell() returns the greeting → unit", manualChecks: "- nothing beyond the unit tests" }));
    engine(["log", key, "testing-agent", "info", `round ${round.n} done: ${done.result ?? done.verdict ?? "finished"}`]);
    return `test round ${round.n} finished`;
  },

  /** agents/pr-manager.md */
  async "pr-manager"(key) {
    instructed(/rebase origin\/\$DEF/, "bring the branch up to date before a PR");
    instructed(/push --force-with-lease origin <branch>/, "push the rebased branch with a lease");
    instructed(/"prUrl":"<url>","prStatus":"open"/, "record the PR on the work entry");
    const flow = flowOf("pr-manager");
    instructed(movesTo(flow.next, "pr-manager"), "hand the feature on when every PR is merged");
    const f = engine(["feature", key]);
    if (f.stage !== flow.stage) return `stage is ${f.stage}: nothing to do`;
    let merged = 0;
    for (const w of f.work) {
      const repo = repoOf(w.repo);
      const [owner, name] = String(repo.githubRepo).split("/");
      if (!w.prUrl) {
        const def = defaultBranchOf(repo, w.worktree);
        git(w.worktree, ["fetch", "origin"]);
        git(w.worktree, ["rebase", `origin/${def}`]);
        sh("sh", ["-c", repo.test ?? "true"], { cwd: w.worktree });
        git(w.worktree, ["push", "--force-with-lease", "origin", w.branch]);
        const pr = await mcp("create_pull_request", { owner, repo: name, title: `${key}: ${f.title}`, head: w.branch, base: def, body: `${key}\n\n${String(f.analysis ?? "").slice(0, 400)}\n\n## Testing\n${f.testReport?.verdict ?? "see the swarm's report"}\n\n🤖 Generated with the fake harness` });
        patch(key, { work: [{ repo: w.repo, prUrl: pr.html_url, prStatus: "open" }] });
        // The tracker shows the PR: add the link when the issue does not have it and the capability is connected.
        if (f.issueUrl && (await canCall("jira_create_remote_issue_link"))) {
          const issue = await mcp("jira_get_issue", { issue_key: key });
          if (!(issue.remote_links ?? []).some((l) => l.url === pr.html_url)) await mcp("jira_create_remote_issue_link", { issue_key: key, url: pr.html_url, title: `PR: ${w.repo}#${pr.number}` });
        }
        continue;
      }
      const pr = await mcp("pull_request_read", { method: "get", owner, repo: name, pullNumber: Number(w.prUrl.split("/").pop()) });
      const status = pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open";
      if (status !== w.prStatus) patch(key, { work: [{ repo: w.repo, prStatus: status }] });
      if (status === "merged") merged++;
    }
    if (merged === f.work.length) {
      engine(["log", key, "pr-manager", "info", "all repo PRs merged; handing on"]);
      engine(["set-stage", key, flow.next, "--by", "pr-manager", "--note", f.work.map((w) => w.prUrl).join(", ")]);
      return `all PRs merged; handed on to ${flow.next}`;
    }
    return "PRs open; waiting for review";
  },

  /** agents/pr-sync.md */
  async "pr-sync"() {
    instructed(/npx tsx engine\/cli\.ts features/, "load the board");
    instructed(/set-stage <KEY> <next stage> --by pr-sync/, "hand on features whose PRs are all merged");
    instructed(/npx tsx engine\/cli\.ts tracker-pending/, "flush the pending write-backs");
    // The stages that hold a feature for its pull requests, and what each hands on to: the definition lists them, from the workflow.
    const holding = new Map(engine(["workflow"]).stages.filter((s) => s.until === "pr-merged").map((s) => [s.id, s]));
    for (const s of holding.values()) instructed(new RegExp("`" + esc(s.id) + "`[^\n]*→ `" + esc(s.next) + "`"), `name ${s.id} as a stage that holds a feature for its pull requests, and ${s.next} as what it hands on to`);
    let advanced = 0;
    for (const f of engine(["features"]).filter((x) => holding.has(x.stage) && x.work?.some((w) => w.prUrl))) {
      const statuses = [];
      for (const w of f.work) {
        const [owner, name] = String(repoOf(w.repo).githubRepo).split("/");
        const pr = await mcp("pull_request_read", { method: "get", owner, repo: name, pullNumber: Number(w.prUrl.split("/").pop()) });
        const status = pr.merged ? "merged" : pr.state === "closed" ? "closed" : "open";
        statuses.push(status);
        if (status !== w.prStatus) patch(f.key, { work: [{ repo: w.repo, prStatus: status }] });
      }
      // A wait stage is moved on by the engine once the statuses say merged; a stage an agent works is handed on here.
      if (statuses.every((s) => s === "merged" || s === "approved") && holding.get(f.stage).kind === "agent") {
        engine(["log", f.key, "pr-sync", "info", "all repo PRs merged; handing on"]);
        engine(["set-stage", f.key, holding.get(f.stage).next, "--by", "pr-sync", "--note", f.work.map((w) => w.prUrl).join(", ")]);
        advanced++;
      }
    }
    let synced = 0;
    if (await canCall("jira_transition_issue")) for (const row of engine(["tracker-pending"])) if (await applySync(row, "pr-sync")) synced++;
    return `${advanced} feature(s) handed on, ${synced} tracker issue(s) synced`;
  },

  /** agents/release-tester.md */
  async "release-tester"(key) {
    instructed(/npx tsx engine\/cli\.ts test-report <KEY>/, "read the testing-agent's report");
    const flow = flowOf("release-tester");
    instructed(movesTo(flow.next, "release-tester"), "hand the tested feature on (a sign-off there is opened by the engine)");
    const f = engine(["feature", key]);
    if (f.stage !== flow.stage) return `stage is ${f.stage}: nothing to do`;
    engine(["test-report", key]);
    const started = now();
    const results = [];
    for (const w of f.work) {
      const repo = repoOf(w.repo);
      git(repo.path, ["fetch", "origin"]);
      const def = defaultBranchOf(repo, repo.path);
      // The merged result: the default branch as the remote has it, in a throwaway worktree.
      const tmp = `${w.worktree}-merged`;
      git(repo.path, ["worktree", "add", "--detach", tmp, `origin/${def}`]);
      const r = sh("sh", ["-c", repo.test ?? "true"], { cwd: tmp, allow: [1] });
      git(repo.path, ["worktree", "remove", "--force", tmp]);
      results.push(`${w.repo}@origin/${def}: ${repo.test} → exit ${r.code}`);
      if (r.code !== 0) {
        engine(["set-stage", key, flow.back, "--by", "release-tester", "--note", results.join("; ")]);
        return "post-merge test failed; sent back";
      }
    }
    patch(key, { testRuns: [{ id: "run-1", startedAt: started, finishedAt: now(), result: "pass", summary: "smoke test of the merged default branch passed", details: results.join("\n") }] });
    patch(key, { testPlan: `1. Check out the default branch.\n2. Run the repo's tests.\n3. Expect them to pass.` });
    engine(["set-stage", key, flow.next, "--by", "release-tester", "--note", "automated test pass; testPlan written"]);
    engine(["log", key, "release-tester", "info", "automated test pass; testPlan written; handed on"]);
    return `tested; handed on to ${flow.next}`;
  },
};

/**
 * An agent this script has no part for, working a stage the workflow gives
 * it (a stage of the installation's own, with an agent from agents/ or from
 * a pack): it does what every stage agent's definition says — look at the
 * feature, leave a note, hand it on to where its stage leads.
 */
async function stageAgent(role, key) {
  const flow = flowOf(role);
  if (!flow.stage) return `the workflow gives ${role} no stage: nothing to do`;
  instructed(movesTo(flow.next, role), "hand the feature on to where its stage leads");
  const f = engine(["feature", key]);
  if (f.stage !== flow.stage) return `stage is ${f.stage}: nothing to do`;
  engine(["log", key, role, "info", `${flow.stage}: checked; handing on`]);
  engine(["set-stage", key, flow.next, "--by", role, "--note", `${flow.stage} passed`]);
  return `${flow.stage} done for ${key}; handed on to ${flow.next}`;
}

// ---------------------------------------------------------------------------
// Which role this run is: said by the task the server wrote
// ---------------------------------------------------------------------------

function roleOf(task) {
  let m;
  if ((m = /lifecycle for feature (\S+) only, as the ([a-z-]+),/.exec(task))) return { role: m[2], key: m[1] };
  if (/Run ONE discovery pass as the swarm's tracker-discovery agent/.test(task)) return { role: "tracker-discovery" };
  if ((m = /Run ONE pass of the swarm's tracker-sync, .* for feature (\S+) ONLY/.exec(task))) return { role: "tracker-sync", key: m[1] };
  if (/swarm's PR-sync job/.test(task)) return { role: "pr-sync" };
  return { role: null };
}

/** `claude` started only to list the tools of the servers it was given (see the header). */
const isToolListing = cli === "claude" && argv.includes("--strict-mcp-config") && argv.includes("--tools") && after("--tools") === "" && !argv.includes("--agent");

async function listTools() {
  const tools = ["ToolSearch"];
  const mcpServers = [];
  for (const [name, s] of Object.entries(L.servers)) {
    const key = name.replace(/[^A-Za-z0-9_-]/g, "_");
    if (env.FAKE_HARNESS_SIGNIN && !s.headers.Authorization) s.headers.Authorization = env.FAKE_HARNESS_SIGNIN;
    try {
      await toolsOf(name); // the handshake, and the first page
      const names = [];
      for (let cursor, page = 0; page < 50; page++) {
        const res = await rpc(name, "tools/list", cursor ? { cursor } : undefined);
        names.push(...res.tools.map((t) => t.name));
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      for (const t of names) tools.push(`mcp__${key}__${t}`);
      mcpServers.push({ name, status: "connected" });
    } catch (err) {
      mcpServers.push({ name, status: /HTTP 401/.test(String(err.message)) ? "needs-auth" : "failed" });
    }
  }
  if (env.FAKE_HARNESS_OUT) fs.writeFileSync(path.join(env.FAKE_HARNESS_OUT, "list-tools.json"), JSON.stringify({ cli, argv, servers: Object.keys(L.servers), cwd: process.cwd() }, null, 2));
  out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: session, tools, mcp_servers: mcpServers, model: after("--model") ?? "fake-model", permissionMode: after("--permission-mode") ?? "default" });
  // A real CLI would now call the model. The caller stops this process first; if it does not, that shows as a "model call".
  await new Promise((resolve) => setTimeout(resolve, Number(env.FAKE_HARNESS_LIST_WAIT_MS ?? 3000)));
  if (env.FAKE_HARNESS_OUT) fs.writeFileSync(path.join(env.FAKE_HARNESS_OUT, "list-tools-model-call.json"), JSON.stringify({ reached: true }));
  out({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: session, total_cost_usd: 0.001, num_turns: 1, duration_ms: 1, usage: {} });
}

async function main() {
  if (isToolListing) return listTools();
  const { role, key } = roleOf(L.task);
  record.role = role;
  record.key = key ?? null;
  record.agent = L.agent ?? role;
  record.servers = Object.keys(L.servers);
  record.definitionChars = L.definition.length;
  started();
  const scripted = role && Object.hasOwn(roles, role);
  if (!role || (!scripted && !key)) {
    record.notes.push(`no script for this task: ${L.task.slice(0, 120)}`);
    ended("Nothing done: this stand-in has no script for the task.", false);
    return;
  }
  if (!L.definition) deviation(`${role} was started without an agent definition`);
  if (cli === "claude" && L.agent !== role) deviation(`the task is for ${role} but --agent is ${L.agent}`);
  say(`Working as ${role}${key ? ` on ${key}` : ""}.`);
  try {
    const result = scripted ? await roles[role](key) : await stageAgent(role, key);
    ended(String(result), false);
  } catch (err) {
    if (!(err instanceof Stop)) record.error = String(err.stack ?? err);
    ended(String(err.message ?? err), true);
    process.exitCode = 1;
  }
}

await main().finally(() => {
  if (env.FAKE_HARNESS_OUT) fs.writeFileSync(path.join(env.FAKE_HARNESS_OUT, `${runId}.json`), JSON.stringify(record, null, 2));
});
