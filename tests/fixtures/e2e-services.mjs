/**
 * Two stand-in services for tests/e2e.test.ts, each behind its own MCP
 * server on loopback (streamable HTTP, JSON answers):
 *
 *   - a tracker with a transition workflow, under the tool names of the
 *     `jira` connector preset;
 *   - a code host with pull requests, under the tool names of the `github`
 *     connector preset.
 *
 * Both speak `initialize`, `notifications/initialized`, `tools/list` and
 * `tools/call`, want a bearer token on every request, and keep what was asked
 * of them: `calls` (every tool call) and `writes` (the ones that changed
 * something). They run inside the test process, so the test reads that state
 * directly. Nothing here reaches beyond 127.0.0.1.
 */
import http from "node:http";

/** A tool answer: JSON as one text block, as MCP servers of this kind give it. */
const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const failure = (message) => ({ content: [{ type: "text", text: message }], isError: true });

/**
 * One MCP endpoint. `tools` is { name: { description, call(args) → value | throws } };
 * a name without `call` is listed and answers "not scripted".
 */
function startMcp(name, token, tools, record) {
  const sessions = new Map();
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, authorization: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401, { "WWW-Authenticate": `Bearer realm="${name}"` }).end();
      const sid = req.headers["mcp-session-id"];
      if (req.method === "DELETE") {
        sessions.delete(sid);
        return void res.writeHead(204).end();
      }
      if (req.method !== "POST") return void res.writeHead(405).end();
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        return void res.writeHead(400, { "Content-Type": "text/plain" }).end("not JSON");
      }
      const reply = (result) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      const fail = (code, message) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code, message } }));
      if (msg.method === "initialize") {
        const id = `${name}-session-${sessions.size + 1}-${Date.now()}`;
        sessions.set(id, { ready: false });
        res.setHeader("Mcp-Session-Id", id);
        return void reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name, version: "0.0.1" } });
      }
      const state = sessions.get(sid);
      if (!state) return void res.writeHead(400, { "Content-Type": "text/plain" }).end("unknown or missing Mcp-Session-Id");
      if (msg.method === "notifications/initialized") {
        state.ready = true;
        return void res.writeHead(202).end();
      }
      if (msg.id === undefined) return void res.writeHead(202).end();
      if (!state.ready) return void fail(-32002, `${msg.method} before the handshake finished`);
      if (msg.method === "tools/list") {
        return void reply({ tools: Object.entries(tools).map(([tool, t]) => ({ name: tool, description: t.description ?? tool, inputSchema: { type: "object" } })) });
      }
      if (msg.method === "tools/call") {
        const tool = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        if (!Object.hasOwn(tools, tool)) return void fail(-32602, `unknown tool: ${tool}`);
        const entry = { tool, args };
        record.calls.push(entry);
        if (!tools[tool].call) return void reply(failure(`${tool} is not scripted in this stand-in`));
        try {
          return void reply(text(tools[tool].call(args)));
        } catch (err) {
          entry.error = err.message;
          return void reply(failure(err.message));
        }
      }
      return void fail(-32601, `method not found: ${msg.method}`);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ url: `http://127.0.0.1:${server.address().port}/mcp`, requests, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

/**
 * The tracker. `toolNames` are the names to list (the preset's); `opts`:
 *   token      the bearer token it wants
 *   site       base of an issue's address
 *   me         the connector's own user
 *   workflow   { status: { category, transitions: { name: status it leads to } } }
 */
export async function startTracker(toolNames, opts) {
  const issues = new Map();
  const record = { calls: [], writes: [] };
  const get = (key) => {
    const issue = issues.get(key);
    if (!issue) throw new Error(`Issue ${key} does not exist`);
    return issue;
  };
  const view = (i) => ({
    id: i.id,
    key: i.key,
    url: `${opts.site}/browse/${i.key}`,
    summary: i.summary,
    description: i.description,
    status: { name: i.status, statusCategory: { key: opts.workflow[i.status].category } },
    assignee: i.assignee ? { display_name: i.assignee, email: i.assignee } : null,
    priority: { name: i.priority ?? "Medium" },
    labels: i.labels ?? [],
    project: { key: i.key.split("-")[0] },
    created: i.created,
    updated: i.updated,
    comments: i.comments,
    remote_links: i.links,
  });
  const transitionsOf = (i) => Object.entries(opts.workflow[i.status].transitions).map(([name, to], n) => ({ id: `${Object.keys(opts.workflow).indexOf(i.status) + 1}${n + 1}`, name, to_status: to }));
  const scripted = {
    jira_search: (a) => {
      const jql = String(a.jql ?? "");
      let found = [...issues.values()];
      if (/assignee\s*=\s*currentUser\(\)/i.test(jql)) found = found.filter((i) => i.assignee === opts.me);
      if (/assignee\s+is\s+EMPTY/i.test(jql)) found = found.filter((i) => !i.assignee);
      if (/statusCategory\s*!=\s*"?Done"?/i.test(jql)) found = found.filter((i) => opts.workflow[i.status].category !== "done");
      return { total: found.length, start_at: 0, max_results: 50, issues: found.map(view) };
    },
    jira_get_issue: (a) => view(get(a.issue_key)),
    jira_get_transitions: (a) => transitionsOf(get(a.issue_key)),
    jira_transition_issue: (a) => {
      const issue = get(a.issue_key);
      const t = transitionsOf(issue).find((x) => x.id === String(a.transition_id));
      if (!t) throw new Error(`Transition ${a.transition_id} is not available for ${issue.key} in status "${issue.status}"`);
      const from = issue.status;
      issue.status = t.to_status;
      issue.updated = new Date().toISOString();
      record.writes.push({ op: "transition", key: issue.key, transition: t.name, from, to: issue.status });
      return view(issue);
    },
    jira_update_issue: (a) => {
      const issue = get(a.issue_key);
      const fields = typeof a.fields === "string" ? JSON.parse(a.fields) : (a.fields ?? {});
      if ("status" in fields) throw new Error("status cannot be set as a field: perform a transition");
      if ("assignee" in fields) issue.assignee = fields.assignee;
      if ("summary" in fields) issue.summary = fields.summary;
      record.writes.push({ op: "update", key: issue.key, fields: Object.keys(fields) });
      return view(issue);
    },
    jira_add_comment: (a) => {
      const issue = get(a.issue_key);
      issue.comments.push({ body: a.comment ?? a.body });
      record.writes.push({ op: "comment", key: issue.key });
      return { ok: true };
    },
    jira_create_remote_issue_link: (a) => {
      const issue = get(a.issue_key);
      issue.links.push({ url: a.url, title: a.title });
      record.writes.push({ op: "link", key: issue.key, url: a.url, title: a.title });
      return { ok: true };
    },
    jira_get_all_projects: () => [...new Set([...issues.keys()].map((k) => k.split("-")[0]))].map((key) => ({ key, name: key })),
  };
  const tools = Object.fromEntries(toolNames.map((n) => [n, { description: `tracker: ${n}`, call: scripted[n] }]));
  const mcp = await startMcp("stub-tracker", opts.token, tools, record);
  return {
    ...mcp,
    ...record,
    issues,
    /** Put an issue on the tracker (what a person does there). */
    add(issue) {
      const now = new Date().toISOString();
      issues.set(issue.key, { id: String(10000 + issues.size + 1), comments: [], links: [], created: now, updated: now, ...issue });
    },
  };
}

/**
 * The code host. `toolNames` are the names to list (the preset's); `opts`:
 *   token   the bearer token it wants
 *   site    base of a pull request's address
 */
export async function startCodeHost(toolNames, opts) {
  const pulls = [];
  const record = { calls: [], writes: [] };
  const find = (a) => {
    const n = Number(a.pullNumber ?? a.pull_number ?? a.number);
    const pr = pulls.find((p) => p.number === n && p.owner === a.owner && p.repo === a.repo);
    if (!pr) throw new Error(`Not Found: ${a.owner}/${a.repo}#${n}`);
    return pr;
  };
  const view = (p) => ({
    number: p.number,
    html_url: p.url,
    title: p.title,
    body: p.body,
    state: p.merged ? "closed" : p.state,
    merged: p.merged,
    draft: false,
    head: { ref: p.head },
    base: { ref: p.base },
    user: { login: opts.login },
  });
  const scripted = {
    create_pull_request: (a) => {
      for (const k of ["owner", "repo", "title", "head", "base"]) if (!a[k]) throw new Error(`missing required parameter: ${k}`);
      if (pulls.some((p) => p.owner === a.owner && p.repo === a.repo && p.head === a.head && p.state === "open")) throw new Error(`A pull request already exists for ${a.owner}:${a.head}`);
      const number = pulls.length + 1;
      const pr = { number, owner: a.owner, repo: a.repo, title: a.title, body: a.body ?? "", head: a.head, base: a.base, state: "open", merged: false, url: `${opts.site}/${a.owner}/${a.repo}/pull/${number}` };
      pulls.push(pr);
      record.writes.push({ op: "create-pr", number, repo: `${a.owner}/${a.repo}`, head: a.head, base: a.base, title: a.title });
      return view(pr);
    },
    pull_request_read: (a) => {
      const pr = find(a);
      const method = a.method ?? "get";
      if (method === "get") return view(pr);
      if (method === "get_reviews" || method === "get_review_comments" || method === "get_comments") return [];
      if (method === "get_status") return { state: "success", statuses: [] };
      throw new Error(`pull_request_read: method ${method} is not scripted in this stand-in`);
    },
    search_pull_requests: () => ({ total_count: pulls.length, items: pulls.map(view) }),
    list_branches: () => [],
  };
  const tools = Object.fromEntries(toolNames.map((n) => [n, { description: `code host: ${n}`, call: scripted[n] }]));
  const mcp = await startMcp("stub-codehost", opts.token, tools, record);
  return {
    ...mcp,
    ...record,
    pulls,
    /** Merge a pull request (what a reviewer does on the code host). */
    merge(number) {
      const pr = pulls.find((p) => p.number === number);
      if (!pr) throw new Error(`no pull request #${number}`);
      pr.merged = true;
      pr.state = "closed";
      return pr;
    },
  };
}
