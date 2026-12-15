# UI redesign spec: generic development agent swarm

Claims about third-party products that the reports did not confirm are tagged **[unverified]** and listed at the end.

## 1. Principles and information architecture

**Principles**
- **Outcome first, depth on demand:** every run has three levels — Result, Steps, Raw (Dify's Result/Detail/Tracing).
- **One run model, several projections:** graph, waterfall and transcript all read the same normalised events.
- **Humans are blocking nodes:** approvals and questions appear in the trace, on the board and in an inbox, never as after-the-fact annotations.
- **Honest totals:** show "unknown" or "partial", never a partial sum as a total.
- **Deep links:** every run, step and work item has a URL, and side peek and full page share one layout (Langfuse).
- **No domain strings in the client:** stage names, agent descriptions and the brand come from server config, replacing `TABS`, `AGENT_DESC` and `STAGE_NEXT_AGENT`.

**Navigation** (five items replace eleven tabs)
1. **Work:** board, list and work-item page.
2. **Runs:** live and recent runs, and the run page.
3. **Inbox:** pending gates and questions, with a count badge.
4. **Insights:** usage, cost and module dashboards.
5. **Settings.**

Optional modules (PR lists and similar) register their own nav entries under a "Modules" group. A global status strip shows running count, pending gates and today's spend.

## 2. Run view

**Header:** agent, work item, stage, harness, model, status, elapsed time, tokens by type, cost, turns, and links to the resumed-from and recovery runs. Tabs: Overview | Trace | Changes | Raw.

**Trace layout:** master-detail. The left pane is the canvas or waterfall; the right pane is the inspector; a collapsible transcript sits at the bottom.

**Graph (default for a single run)**
- The agent is the root node, with attached model, tool-group and connector sub-nodes (n8n's pattern); each shows call count and error count.
- Steps run left to right as a chain: LLM turn → tool calls → next turn. Parallel calls stack vertically.
- A sub-agent is a collapsed container under its spawning tool call, with a live "currently doing" line, and expands into its own lane.
- Repeated calls to the same tool collapse into a group with a count.
- Aggregated/Expanded toggle (Langfuse): Aggregated shows one node per tool with counters, Expanded shows the as-it-ran chain. Runs over about 150 steps open in Aggregated.
- Node states: queued, streaming (pulse), ok, error, denied, waiting-on-human. Gates and questions render as distinct nodes with their action buttons.

**Waterfall:** rows form a tree with time bars coloured by kind, and latency, tokens and cost rolled up to parents. It has fit and zoom controls. It is the default for long runs, for latency and parallelism questions, and on narrow screens, and it is the accessible equivalent of the graph.

**Inspector:** input and output side by side, rendered as Markdown, JSON tree or diff. It shows thinking (collapsed), timing, tokens by type, cost, model, stop reason and the full error. The tool input is always kept on failure. It includes copy, "open raw event", and search-in-run with highlight-to-filter.

**Normalised event stream** (harness-agnostic, append-only, each event has `seq`):
- `run.started`: runId, parentRunId, resumedFrom, agent, harness, model, tools, connectors, effort, budget, stored launch prompt.
- `llm.turn`: id, parentStepId, model, startedAt, endedAt, stopReason, usage (input, output, cacheRead, cacheWrite), costUsd, costSource (`reported`, `computed` or `unknown`), text and thinking blocks.
- `llm.delta`: streaming text, where the harness provides it.
- `tool.call` and `tool.result`: paired by id, with name, connector, input, output, isError, startedAt, endedAt, and `truncated` plus `blobRef` for lazy fetch.
- `subagent.started` and `subagent.ended`: the container step id, type, tokens, duration.
- `human.request` and `human.response`: kind (gate, question or tool approval), options, answer, actor.
- `annotation`: hook, rate limit, permission denial.
- `run.ended`: status, totals, durationApiMs, ttftMs, sub-agent stats.

The adapter for the current harness must de-duplicate assistant events by `message.id`, compute per-turn cost from a price table, and normalise missing timestamps.

**Delivery:** `GET /api/runs/:id/trace?after=<seq>` plus an SSE tail, with the parse cached by mtime and size. Payloads over about 8 KB are fetched by step id. Secrets are redacted server-side.

## 3. Swarm view

**Board:** columns are the configured stages, and cards move automatically. Each card shows title, source id, active agent and a live last-step line, elapsed time, running cost and a gate badge. A "Needs you" lane or filter is pinned first. A list toggle provides dense sorting and filtering.

**Activity strip:** concurrent runs as swimlanes on a shared time axis. Clicking a lane opens the run in side peek.

**Work-item page:**
- Stage rail across the top.
- Hand-off timeline (evolving `Flows.tsx`): run cards joined by hand-off edges labelled with the artefact passed (analysis, diff, review verdict), with gates and bounces back to an earlier stage drawn explicitly.
- Tabs: Overview, Runs, Changes and PR links, Questions and gates, History.

**Inbox:**
- Each item shows the request in Markdown beside a context panel (state, last run, diff).
- Declared outcomes are one-click buttons with a feedback field (CrewAI, Dify).
- Each item shows its age, and its expiry if configured.
- Every decision is recorded as an audit event and appears in the trace.
- Approvals are policy-based, not per action.

**Steering:** a message box under a live run, applied after the current tool call (Copilot), only where the harness supports it.

## 4. Settings

Left sub-navigation; every section is a list with a detail form and a "used by" panel.

- **Harnesses:** binary or endpoint, default model, capability flags (streaming, sub-agents, steering, cost reporting), and a "Run probe" button.
- **Connectors (MCP):** add by URL or command, auth, and a Test button that lists the discovered tools and latency. Shows the dependent agents (n8n's credential dependency view).
- **Projects:** repositories, paths, default branch, worktree policy.
- **Workflow:** stages, transitions, gates and the agent per stage, edited as a form with a read-only diagram preview.
- **Agents:** prompt, tool allowlist, model, launch policy, version history with per-version cost.
- **Schedules:** cadence, last and next run, enable toggle, run now.
- **Modules:** enable or disable, and their nav entries.
- **Appearance:** theme and density.

## 5. Technology

- **Stack:** keep React 18, Vite and TypeScript, and add no dependencies for the first version.
- **Graph:** no library is needed. A run is a tree with ordered children, so a deterministic layered layout is about 200 lines. Nodes are absolutely positioned HTML, edges are SVG paths, and pan and zoom are a CSS transform. Reconsider a graph library only if an editable workflow canvas is wanted later.
- **Routing:** a small in-house path router replaces the hash `Tab` union.
- **CSS:** split `styles.css` into a tokens file plus per-component files. Split `Drawer.tsx` and `App.tsx` as their screens are rebuilt.
- **Theming:** semantic tokens (surface, text, border, accent, and state and kind colours) under `[data-theme]`, defaulting to `prefers-color-scheme`, with the choice persisted. The current palette becomes the light theme. Kind and state colours must pass contrast in both themes and are always paired with an icon or label. A hand-drawn SVG icon set replaces the emoji.
- **Accessibility:** the waterfall is an ARIA treegrid with arrow-key navigation, and graph nodes are focusable in the same order. `T`, `G` and `D` switch views and `/` searches. Live regions announce only status changes, and `prefers-reduced-motion` is respected.
- **Performance:**
  - Hand-rolled row windowing in the waterfall and transcript.
  - Graph culling outside the viewport, with Aggregated as the default for large runs.
  - Events appended by `seq`, with stream updates batched per animation frame.
  - Lazy payloads.
  - Roll-ups computed incrementally.
  - Target: 5,000 steps at a smooth scroll.

## 6. Build order

| # | Step | Size | Verify |
|---|---|---|---|
| 1 | Normalised event schema, adapter, `/trace` endpoint with cursor, SSE and blob fetch | L | Golden-file tests on real logs; tool calls pair with results; computed cost matches `total_cost_usd` on finished runs; an interrupted run shows partial totals |
| 2 | Tokens, dark theme, router, new shell and nav, config-driven strings | M | Both themes pass contrast; old hash links redirect; no hard-coded domain strings remain |
| 3 | Run page: header, waterfall, inspector, search | L | 5,000-step log scrolls smoothly; keyboard-only walkthrough; failed tool shows its input |
| 4 | Live streaming, running totals, sub-agent nesting | M | A live run updates without full re-parse; sub-agent cost is attributed |
| 5 | Graph canvas with Aggregated/Expanded | L | Layout snapshot tests; same step selection in graph and waterfall |
| 6 | Board, activity strip, work-item hand-off timeline | M | Cards move on stage change; bounce-backs are drawn |
| 7 | Inbox and gate nodes | M | Approve, reject and answer round-trip to the engine; the decision appears in the trace; survives a server restart |
| 8 | Settings sections | L | Connector test lists tools; harness probe passes; a workflow edit changes the board columns |
| 9 | Steering, run comparison, export | S–M | Only shown when the harness capability flag is set |

## Unverified third-party claims

Nothing in the spec depends on any of these.

- n8n: node-by-node highlighting during a run (memory).
- Langflow: per-component run button and output inspection, and global variables (memory).
- Flowise: the Executions step tree and the central Credentials page (memory). The docs site did not resolve, so Flowise was read from the docs' GitHub source only.
- Dify: status and token totals on the Logs page (search snippet).
- LangSmith: the waterfall view (changelog snippet) and workspace secrets (memory).
- Langfuse: "LLM connections" (search snippet).
- Phoenix: sub-agent spans nesting under the parent tool span (search snippet).
- AgentOps: per-call cost (third-party claims only) and time-travel debugging (homepage only).
- OpenHands: confirmation mode (search snippet).
- Vibe Kanban: automatic card moves (search snippet); its README says the product is sunsetting.
