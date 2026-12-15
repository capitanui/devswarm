# Swarm

A development agent swarm. It takes the issues assigned to you in your issue
tracker — or claimed from your team's backlog — through a **feature
lifecycle** you configure: from "analyse, implement, open a pull request" up
to analysis, a human approval gate, implementation in a git worktree, internal
review, PR review, testing and a post-merge metrics check — with stages and
agents of your own where you want them, and an **interactive UI** to monitor
and steer the work.

Nothing about one company, tracker or toolchain is built in. The product name,
the tracker (provider, team, issue addresses, key pattern, status map), the code
host, the projects, the agent harness and the optional modules all come from
`.swarm/config.json`. Every external service is reached by the agents through
**MCP connectors** set up in Settings; the engine itself never makes a network
call. What belongs to one company — its agents, prompt knowledge and optional
modules — lives in **packs**: one folder each under `packs/`, found there by
itself and switched on in the config. One ships with this repository, the
demo pack [`packs/hello-world`](packs/hello-world): it does nothing until you
enable it, and it is what you copy to start a pack of your own
(`npx tsx engine/cli.ts pack new <name>`).

The swarm server drives the lifecycle itself: a deterministic **tick** asks
the engine which agent each feature needs next and starts every specialist as
its own headless agent run. Agents never message each other — the engine state
is the hand-off. Its single source of truth is a set of plain JSON files under
`.swarm/`, so the agents and the UI never block on each other and nothing is
lost on a crash.

## Lifecycle

The lifecycle is **data**, not code: `workflow.stages` in the config is the
ordered list of stages a feature passes, and **Settings → Workflow** is its
editor. A stage is one of five kinds:

| Kind | What happens there | It names |
| --- | --- | --- |
| `agent` | an agent works the feature | the agent, where it hands on to (`next`), where a failure or a bug report sends the feature back (`back`), how often (`retries`), whether an interrupted run is resumed (`recoverable`), whether its work is test rounds with recorded evidence (`testRounds`), what to do when the agent cannot run (`onMissing`: wait for you, or skip the stage), optionally a cost cap (`budgetUsd`) |
| `gate` | waits for your approval | approve → `next`, reject → `back` |
| `question` | holds a feature whose agent asked you something | where the answers send it (`back`; by default the stage that asked) |
| `wait` | waits for something outside | `until`: `pr-merged` (every pull request merged) or `signoff` (your sign-off), then `next` |
| `terminal` | `done`, `canceled`, `failed`, `blocked` — fixed, in every lifecycle | — |

Three templates are built in; pick one in the setup wizard or in Settings, and
edit it from there:

```
minimal    [discovered] → [analyzing] → [implementing] → [in_review] → [done]
           no gate, no internal review, no test stages, no metrics check

standard   [discovered] → [analyzing] → [awaiting_approval] ◀ GATE (you)
           → [implementing] → [review] → [in_review] → [done]
           (the default of a new installation)

full       [discovered] → [analyzing] → [awaiting_approval] ◀ GATE (you)
           → [implementing] → [review] → [verifying] → [in_review] → [testing]
           → [awaiting_test_signoff] ◀ SIGN-OFF (you) → [analyzing_metrics] → [done]
```

In each of them an agent with a blocking question parks the feature in
`[awaiting_answers]` until you answer, a review or a test that fails sends it
back to `[implementing]`, and `[in_review]` holds it until its pull requests
are merged. An installation from before the lifecycle was configurable is
migrated to `full`, written out stage by stage, and behaves as it did.

Stage ids are yours to choose (`security_review`, `design_check`, …): a stage
the core has never heard of needs an entry in `workflow.stages` and an agent
file — in `agents/`, or in a pack — and nothing else. See
[A stage of your own](#a-stage-of-your-own).

Any stage can drop to `[blocked]` (needs you) or `[failed]` (with a reason).
That is the whole core: an issue assigned to you, through to done. Everything
else — the team's backlog to claim from, the list of your pull requests,
review requests, the Slack bot — is an
[optional module](#optional-modules), off until you switch it on.
The full diagram, the engine model, the specialist agents, and the state-store
layout are documented in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

> **Before you install:** agents started by this tool act as you, unsandboxed. Read [SECURITY.md](SECURITY.md) for what protects you and what does not.

## Requirements

- **Node.js 20.19 or newer (22.12 or newer on the 22 line)** and **git 2.31 or newer**.
- **macOS or Linux** (bash 3.2+). Windows is not supported natively and has
  not been tested: the start script, the push guard and the hooks are bash.
  WSL follows the Linux path. See [Platforms](#platforms).
- **An agent harness CLI on your `PATH`**: Claude Code (`claude`), the OpenAI
  Codex CLI (`codex`), or both, each signed in the way that CLI expects.
- **MCP servers for your services.** At least an issue tracker and a code
  host; CI, logs, metrics, cloud and a browser are optional. The swarm does
  not ship these servers: you run or subscribe to them, and tell the swarm
  where they are.
- A **local checkout** of each repository the swarm may work in, with push
  access to its remote.

## Quick start in a new environment

Nothing has to be edited by hand. A clone has no configuration; the first
start creates what it needs and the control panel walks through the rest.

### 1. Install

```bash
git clone <this repository> swarm && cd swarm
./scripts/install.sh        # npm install in the root, ui/server and ui/client
```

### 2. First run

```bash
npm start                   # same as ./scripts/start.sh
```

Open the address it prints — **http://localhost:5173** unless that port is
taken (see below). On first start the server

- creates the data directory `.swarm/` in the checkout (set `SWARM_DATA_DIR`
  to keep it elsewhere) and a private API token, `.swarm/server-token`;
- renders the agent and command definitions for the installed harness
  (`.claude/agents`, `.claude/commands` — generated, git-ignored);
- listens on `127.0.0.1:7717` only. Other ports: `PORT=… SWARM_CLIENT_PORT=…
  npm start`, or later **Settings → Server** (`server.port`,
  `server.clientPort`).

Ctrl-C stops everything except agent runs in progress.

**Ports that are taken.** The start script checks both ports first:

- 7717 or 5173 held by another program, and you set no port: the swarm moves
  to the next free one (7718, 5174, …), says so, and saves it in this
  machine's config (`.swarm/config.local.json`), so its address stays the same
  from then on. Settings → Server shows and changes it.
- A port you chose (`PORT` / `SWARM_CLIENT_PORT`, or `server.port` /
  `server.clientPort`) that is taken: it is not changed behind your back. The
  start stops, naming what holds the port and a free one to use instead.
- This same swarm (the same data directory) already running: nothing is
  started beside it. The start stops and prints the address of the running one.

### 3. The setup wizard

While something essential is missing, the board is replaced by a wizard. Each
step saves on its own and can be revisited under **Settings**.

1. **Harness** — the CLIs found on `PATH`, with their versions.
2. **Tracker connector** and 3. **Code-host connector** — see the next
   section.
4. **Test** — connect to each server and compare its tools with the map.
5. **Project** — name, `owner/repo` on the code host, the local checkout,
   default branch, and the build, test and lint commands.
6. **Identity** — your login on the code host and your user on the tracker
   (kept in the local file, never in the shared profile).
7. **Lifecycle** — the template to start from: minimal, standard (the
   default) or full. Change it stage by stage later, under **Settings →
   Workflow**.
8. **Status map** — which tracker status, or transition, a feature's stage
   maps to. A tracker preset proposes one; you confirm it.
9. **Modules** — optional features, all off by default: the team backlog,
   your pull requests, review requests, the Slack bot,
   and what an installed pack adds. Tick what you want, or none.

The same checklist in a terminal: `npx tsx engine/cli.ts onboarding`.

Then put an issue on the tracker, assign it to yourself, and either wait for
the next tick or press **Refresh** / run `npm run tick`. The issue appears on
the board, is analysed, and — on a lifecycle with an approval gate — stops
there for you.

### 4. Connect your services through MCP connectors

A **connector** is one MCP server plus a map from the swarm's *capabilities*
(`tracker.issue.get`, `codehost.pr.create`, `ci.logs.read`, `logs.query`, …)
to that server's tool names. Agents ask for capabilities; the connector says
which tool provides each one here, and how to use it. The engine and the
server never call your services themselves.

Under **Settings → Connectors → Add**, pick a preset or start blank:

| For | Presets |
|---|---|
| Issue tracker | `jira`, `linear` |
| Code host | `github`; `gitlab` (connector only — see below) |
| CI | `github-actions`, `jenkins` |
| Logs and metrics | `grafana`, `splunk`, `opensearch`, `elasticsearch`, `aws-cloudwatch` |
| Cloud resources (read-only) | `aws` |
| Browser (UI tests) | `browser` |
| Anything else | `generic-mcp` — a blank entry for any MCP server |

**Code hosts:** GitHub (github.com or a self-hosted host) is the only code
host supported end to end. The `gitlab` preset is a connector template: it
gives agents the code-host capabilities through GitLab's MCP server, but the
code-host module that builds and parses PR addresses and references is
GitHub-only, and `codeHost.provider` accepts `github` only. On GitLab, PR
links, the pull-request list, review links and PR references would be wrong, so treat
GitLab as not yet supported for the lifecycle.

**Already connected in your harness?** If your harness has the service as an
MCP server — added to Claude Code and signed in there, an entry in Codex's
config — choose **Use a server my harness already has** instead of declaring
it again. The swarm asks the harness which servers it has (from its
configuration files; no model is involved), you pick one and, if you like, a
preset for its capability map. Such a connector has no address and no secret
in the swarm.

- **Test** lists the server's tools. When the harness's configuration is
  enough to reach the server (a command, an address with a static header)
  the swarm lists them itself. When the harness holds the sign-in (OAuth),
  the test says so and offers **List Through The Harness**: one minimal
  start of the harness that only reports the tools. It is never started on
  its own, and the button shows what it costs.
- The connector counts once its tools are listed and the capabilities you
  mapped point at listed tools; until then Settings, the setup check and the
  launch gate say exactly what is missing. The card shows the cached list
  with its age and a **Refresh**.
- A test in the editor is kept: Save right after it and the connector is
  stored with the tools that test listed. A preset chosen for the capability
  map is saved enabled — its setup steps (install, token, secret) do not
  apply.
- It can only be used by runs on that harness. An agent that needs it is not
  started on another one (a fallback to another harness is skipped; a resume
  pinned to another harness starts fresh instead).
- Its server must not have the name of a connector you declared yourself
  (two servers under one name in a run): Settings refuses to have both
  enabled. Several connectors may use the same server of the harness.
- Limits: on Claude Code only servers that are in a configuration file
  (user, project or local scope) can be used — not account connectors or
  servers a plugin brings (add the server to Claude Code at user scope to
  use it). That Claude Code applies a sign-in it holds (OAuth) to a server
  given to a run this way has not been confirmed without a model run:
  **List Through The Harness** uses the same mechanism, so its result shows
  whether it works on your machine. The Codex side is written from its
  documentation and has not been checked against a CLI. Details in
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (Connectors).

For each connector you declare yourself:

1. Give the server's **address** (`http` / `sse`) or **command** (`stdio`). A
   command is shown in full and must be confirmed before it is saved or run;
   it is started without a shell.
2. Store its **credential** as a secret (write-only; kept in
   `.swarm/secrets/` with mode 0600, referenced as `${secret:NAME}`). It is
   never written to the config, a log or a command line.
3. Press **Test**. Every tool name in the map is compared with the tools the
   server really lists; a name that differs gets a one-click correction. A
   preset is a template written from the product's documentation and stays
   unconfirmed until this test passes against your server.
4. For a tracker, **apply the preset's settings** (issue address, key
   pattern, status categories, status map) after putting your own site in
   the address.

What happens when something is not connected is decided before a run starts,
never half-way through it:

- no tracker connector: discovery is not started, and the tick says so;
- no CI connector: the PR agents read the checks on the pull request instead;
- no logs or metrics connector: the metrics stage is **skipped**, with the
  reason recorded on the feature, and the feature goes to `done`;
- any other required capability: the agent is not started and the feature
  shows which capability to connect.

### 5. Add a second harness

Install the other CLI and sign in to it; **Settings → Harnesses** then shows
it as available. Choose there

- the **default** harness and its **fallbacks**,
- a harness **per agent** (for example the reviewer on a different one),
- the **model per tier** for each harness — agents name a tier (fast,
  standard, reasoning), never a model,
- for Codex, a **price table**, since it reports tokens but not cost.

See [Harnesses](#harnesses) for what differs between them. The Codex adapter
was written from public documentation and is exercised in tests by a scripted
stand-in only; try it on one low-risk agent first.

### 6. Packs (optional)

A **pack** carries what belongs to one company or one team: extra agents and
commands, text added to core prompts, connector presets, optional modules
with their own tabs and routes. A pack is a folder under `packs/`. **Every
folder there that has a `pack.ts` is found by itself** — at the next start,
with nothing to register — and listed under **Settings → Modules → Packs**
and by `npx tsx engine/cli.ts pack list`, with what it brings and where it
came from (shipped with the swarm, or installed on this machine). A pack that
is found does nothing until you enable it.

One pack ships in that folder, the demo pack `packs/hello-world`. To see it
work: **Settings → Modules**, tick the pack `hello-world` and its **Greeting**
module, save, restart. To start a pack of your own, copy it:

```bash
npx tsx engine/cli.ts pack new acme     # packs/acme: the demo under names derived from "acme"; says what to do next
```

To bring in a pack that exists somewhere else:

```bash
npx tsx engine/cli.ts pack add <git URL | local folder>   # clones or copies it to packs/<name>, checks it, says what it brings
npm start                                                  # loads it; nothing else to run
```

Git tracks the demo pack and ignores every other folder under `packs/`, so
installing or creating a pack leaves the checkout clean; a pack of your own
is its own repository, or is tracked here with one more line in `.gitignore`
(`!/packs/<name>/`).

The same from the control panel: **Settings → Modules → Install pack** — type
the git URL or the folder, look at what it brings, confirm.

> **A pack is code that runs inside the swarm server with your credentials.
> Install it only from a source you trust.** There is no catalogue of packs
> and nothing updates by itself: a pack comes from the source you type, and a
> cloned one is updated by you, with git, in `packs/<name>`.

Installing switches nothing on, but an installed pack's declaration file is
loaded by the swarm's processes from then on, so install only code you
trust. Its modules, agents and jobs do nothing until the pack is
enabled — **Settings → Modules → Packs**, or `"packs": ["<name>"]` in
`.swarm/config.json` — and its modules are switched on; then restart, since
pack code is loaded when the server starts (`npm start` also builds the
client again, which a built deployment needs for the pack's screens). To
remove one, take it out of `packs` and run
`npx tsx engine/cli.ts pack remove <name>` (or **Remove** in the same place).
By hand it is a clone or a copy into `packs/<name>` — a real directory, never
a symbolic link. More: [docs/PACKS.md](docs/PACKS.md#installing-a-pack).

A config that names a module whose pack is not installed still loads: the
server and Settings → Modules say "module <id> is configured but its pack is
not installed — install it or remove the block", and leave the switch and the
block as they are.

Writing your own, step by step: [docs/PACKS.md](docs/PACKS.md).

### Platforms

| | Status |
|---|---|
| macOS | Supported. Start at login: `npm run autostart -- install` (a LaunchAgent). |
| Linux | Supported. `npm run autostart -- install` writes a systemd user unit. Desktop notifications need `notify-send`. |
| Windows | Not supported natively, not tested. Use WSL. `npm run autostart` only prints the Task Scheduler step to do by hand. |

The scripts need only Node, git and POSIX `ps`; `lsof`, `pgrep`, `curl` and
`jq` are used when present. `status`, `restart`, `logs`, `uninstall` and
`print` are the other autostart actions.

## Settings

Everything the wizard sets is on the **Settings** page afterwards:

| Section | What it holds |
| --- | --- |
| Environment | product name, your identity, profile import / export |
| Harnesses | detected agent CLIs and versions, default harness, per-agent choice, tier → model map |
| Connectors | MCP servers: add from a preset or blank, or use one the harness already has; capability map, write-only secrets, Test, used-by agents |
| Projects | name, remote, local path, default branch, build / test / lint commands |
| Workflow | the lifecycle: template, stages (add, remove, reorder; kind, agent, targets), a diagram of the result, tracker status / transition map |
| Agents | every agent's prompt, tools and launch policy |
| Schedules | job intervals, enable, run now (a module's jobs are listed while it is on) |
| Modules | optional features and packs (a change needs a restart) — see [Optional modules](#optional-modules) |
| Server | host, port, dev client port, where the API token is kept, recent settings changes |
| Appearance | theme (system, light, dark) and density (comfortable, compact) — kept in the browser |

The page has its sections in a left navigation with a **search box** (it
finds a section by its name or by what is set on it — "token", "gates",
"model tiers"). A section with **unsaved changes** is marked there, and
leaving it — by a link, the navigation, the command palette, or closing the
tab — asks first. That covers the section forms, the connector dialog and
an agent's prompt editor; closing either of those two with unsaved changes
asks as well. A section whose saved values the running server does not
use yet is marked **restart needed**, and the page says which settings.
**Connectors** opens with every connector's state (ready, disabled, not
usable and what is missing, unconfirmed tool names, failed test) and the
**capability coverage**: each capability, the connectors that provide it,
the agents that use it, and the ones agents rely on that nothing provides.
**Harnesses** has a table of every capability flag per harness with how it
was established (from the CLI's help, from its documentation, seen in use,
or not established), and a **Run probe** button per harness: it checks that
the CLI is on the server's PATH and answers when asked for its version, and
says which check failed. A probe starts no agent run.
**Workflow** is the lifecycle editor, and it is a **canvas** drawn the way
a run is: one box per stage, left to right along what each hands on to
(solid lines), with what it sends work back to (dashed), a gate's "no" and
the answers to questions drawn apart, the stages every workflow has
(blocked, failed, canceled, backlog) set to one side, and below the
lifecycle the **Automations** — the agents, jobs and decisions that are not
stages, by module, with what starts what, and a line from the lifecycle
tick up to the lifecycle it moves work through. The canvas opens on the
lifecycle at a size that reads, as many boxes to a line as fit at that
size; **Lifecycle** and **Automations** jump to either part, and **Fit**
lays the whole definition out again so that all of it shows. Pan and zoom
work as on the run page.

- **Click a box** to set it up in the panel that opens over the right of
  the canvas (a sheet from the bottom on a narrow screen; the box is moved
  into what stays in sight): name, id, kind, agent, where it hands on
  to and sends back to, send-backs allowed, resume, what happens when its
  agent cannot run, test rounds, cost cap, tracker status — and how its
  agent is started or who decides there, with the rule in plain words and
  the explicit confirmation before anything acts outside without you. A
  new **id** is applied as a whole — when you leave the field, or with
  Enter — and what points at the stage follows; an id another stage has is
  refused, and nothing changes while one is being typed.
  **Click a line** to see what it means, point it elsewhere, or remove it
  where a stage may do without.
- **+** on a line puts a step there (an agent, an approval gate, questions,
  a wait) and rewires its neighbours; **+** after the last stage of a branch
  appends. **−** on a box (or Delete) removes it and connects what led to
  it with what it led to — asking first when work items are in that stage,
  or when other stages send work back to it (it offers where they should
  send it instead). **Drag** a box onto a + to move it, or use Move Earlier
  / Move Later (Alt + ← / →). **Undo** and **Redo** (Ctrl / ⌘ + Z) walk the
  edits of the session.
- The **template** picker (minimal, standard, full) loads a template onto
  the canvas, asking first when there are unsaved edits; a definition that
  is none of them shows as **Custom**.
- **List** is the same draft as a form — one row per stage — and the view a
  narrow screen opens in. Switching views keeps every edit.
- Keyboard: arrow keys walk the boxes, Enter opens a box's settings, + adds
  a step after it, Delete removes it, Escape closes; Shift + arrow pans, 0
  fits.

The definition is checked as you edit — by the server, with the checks a
save runs — and what is wrong is marked on the box or the line it concerns
and listed in the strip above the canvas (click a problem to go to its box):
a duplicate id, an agent that has no definition, a stage nothing leads to,
no way to `done`, a cycle that neither an agent nor a person is part of.
**Save** is off, and says why, while a problem remains. A saved
workflow is in effect at once, without a restart: the agents are rendered
again for it, and the **board's columns** follow it — one column per stage an
agent works; stages left without an agent share a "No agent" column. A
feature that is in a stage the new workflow no longer has is not lost: it is
shown in a **Not in this workflow** column, no agent is started for it, and
its drawer offers **Move** to a stage that exists
(`npx tsx engine/cli.ts set-stage <KEY> <stage> --by you --force` does the
same). So that it is not forgotten, the save (and the editor, before you
save) warns which features a definition leaves without a stage, and each of
them is an item of the **inbox** until it is moved.

Settings writes go through `GET/PUT /api/settings/<section>`: validated as a
whole, refused with the field each problem is in, and recorded in
`.swarm/audit.log` (who, when, which paths — never a value).

**Profile.** `Export Profile` (or `npx tsx engine/cli.ts profile-export`)
writes everything that can be shared — no secret, no identity, no path of the
machine; a value that names such a path is left out and listed. `Import
Profile` (or `profile-import <file>`) replaces the shared profile and leaves
the local file alone. The preview says what the import would remove; what an
export left out as machine-specific is kept as the importing install has it.
A profile exported by an earlier config version is brought up to date on
import the way a config file is (a version-2 profile gets the three views it
had built in switched on as modules, and the preview says so); a profile
without a `version` is refused.

**Where things live.** The application directory is the checkout. The data
directory — the one that contains `.swarm/` — is `SWARM_DATA_DIR` (default:
the checkout; `SWARM_ROOT` is its earlier name and still read).

### Configuration files

All configuration is read and written through `engine/config.ts` (one
versioned schema, validated on every load). Three layers, later ones win:

1. built-in defaults — a fresh install: no projects, every optional module off;
2. `.swarm/config.json` — the installation's profile: tracker, code host,
   projects (name, `owner/repo`, default branch, build/test commands),
   schedules, server host/port, default harness, `modules` switches (the core modules `teamPool`,
   `myPullRequests`, `reviewRequests` and `slack`, plus the modules
   of the installed packs — `GET /api/modules` lists them; a pack's module
   also needs its pack in `packs`);
3. `.swarm/config.local.json` — per machine: `identity` (your
   code-host login and tracker user), project checkout paths (absolute,
   relative to the repo root, or with `~` / `${VAR}`), and `secrets`.

Nothing under `.swarm/` is committed: a clone has no config and starts as a
fresh install (no tracker, no projects, no connectors, every module off). A
pack may ship the profile of the installation it was written for as an
example — `packs/<name>/profile.json`; copy it to `.swarm/config.json` to
run as that installation.

A secret's value is never written to a config file: `secrets` holds
references — `env:NAME` or `file:path` — resolved when used. A value entered
in Settings is stored by the swarm itself, in `.swarm/secrets/<name>` (mode
0600), and the config refers to that file; a reference to an environment
variable or a file you manage yourself stores nothing. The environment variables that used to tune
the server (`TICK_INTERVAL_MS`, `PR_SYNC_MODEL`, `HOST`, `PORT`, …) still work
and override the config.

`npm run engine -- config` prints the effective config (`config server.port`
for one value) and `npm run engine -- config-check` validates the files. A
file of an earlier config version is migrated on first load; the old file is
kept beside it (`.swarm/config.json.v<N>.bak`). Config version 3 made the team
backlog, the pull-request list and the review requests optional modules: a
version-2 file had all three, so the migration switches them on
(`modules.teamPool`, `modules.myPullRequests`, `modules.reviewRequests`) and
nothing an existing installation showed goes away; a new installation starts
with them off. The server picks up edits without a restart and
re-arms its schedulers; switching a module on or off, or changing the server
address, needs a restart.

## Running it

One command starts every component, from the repo root:

```bash
npm start            # same as ./scripts/start.sh
```

| Component | What it is | Address |
|---|---|---|
| backend | UI server: Fastify API + SSE over `.swarm/`, runs the background jobs | http://127.0.0.1:7717/health |
| frontend | Vite + React control panel | **http://localhost:5173** (open this) |
| module processes | The separate process of each enabled module that has one (`engine/cli.ts module-processes` lists them). The Slack bot is one: `modules.slack.enabled`, started once its settings are complete (Settings → Slack; or the environment, or a `slack/.env`) — otherwise one line says what is missing. The list is followed while everything runs: the bot starts when its settings are saved and stops when the module is switched off, without a restart; a process that dies is started again after a few seconds (longer each time it dies soon after its start, up to a minute) | DM the bot in Slack |

Logs are interleaved in one terminal, each line prefixed with
`[backend]`, `[frontend]` or the module's id (`[slack]`). **Ctrl-C stops everything** except
agent runs that are in progress. Those keep going and are adopted when you
start the swarm again (`--kill-agents` / `KILL_AGENTS=1` stops them too).

- The script first checks for Node 20+ and validates the config (a missing
  one is fine: the wizard takes over). Both ports come from the config
  (`server.port`, `server.clientPort`) unless `PORT` / `SWARM_CLIENT_PORT`
  are set (Settings → Server shows which is in effect). It refuses to start
  if the two are the same, or if either port is already taken, which
  usually means the swarm is already running. Missing dependencies are
  installed automatically.
- If the backend or frontend exits, the rest is stopped too. If only a
  module's process exits, the UI keeps running. (The Slack bot does not exit
  over a bad token or missing settings: it waits, and says so in Settings → Slack.)
- Options: `./scripts/start.sh --no-<module id>` skips that module's process
  (`--no-slack`, or `SLACK=0 npm start`, skips the bot). Server env vars pass through, e.g. `TICK_INTERVAL_MS=0 npm start`.
  `./scripts/start.sh --help` lists them.

### Server access

The API can edit agent prompts and start runs, so it is locked down:

- **Loopback only.** The server listens on `127.0.0.1:7717`. `HOST` and `PORT`
  change that; the Vite proxy and the Slack bot follow the same variables (or
  `SWARM_API` for a full URL). With a non-loopback `HOST`, list the names
  clients use in `SWARM_ALLOWED_HOSTS` (comma-separated `host:port`).
- **Bearer token.** Created on first start in `.swarm/server-token` (mode 0600,
  gitignored) and required on every route, SSE streams included, except
  `/health` and the static client files. Delete the file and restart to rotate
  it.
  - Scripts: `curl -H "Authorization: Bearer $(cat .swarm/server-token)" http://127.0.0.1:7717/api/features`
  - Dev client (`:5173`): the Vite proxy adds the header, so the browser never
    holds the token.
  - Built client served by the backend: loading the page over loopback sets an
    `HttpOnly`, `SameSite=Strict` session cookie. Its value is derived from
    the token (it is not the token) and only works from this machine, because
    browsers also send a `localhost` cookie to other local ports.
  - Slack bot: reads the token file (or `SWARM_API_TOKEN`).
- **Same origin only.** Requests with an unexpected `Host`, or an `Origin` other
  than the server's own or the dev client's (`SWARM_CLIENT_URL`), get 403, and
  so do browser requests from another site or another local port. Following a
  link to the panel from another site still opens the page.
  Mutations with a body must be `application/json` (415 otherwise).

Any process of any user on this machine that can open the panel on loopback
gets the same access as you. Opening the panel from another machine is not
supported yet; only API clients with the token work over a non-loopback `HOST`.

To run the components separately instead, use one terminal each:

```bash
npm run ui:server     # backend
npm run ui:client     # frontend
npm run slack         # Slack bot (optional; needs the backend)
```

### Driving the swarm

- **Automatic (default):** while `ui:server` is running it ticks on its own —
  see [Background PR jobs](#background-pr-jobs-automatic) below. New tracker issues
  are picked up without any cron setup. Disable with `TICK_INTERVAL_MS=0`
  (or the rule `tick` in [Automation](#automation)); `/swarm-poll-setup` shows and changes the
  cadence.
- **Run once:** `/swarm-tick` (or `npm run tick`) asks the running server for a
  single tick immediately — handy for a first run or to apply inbox intents
  without waiting for the schedule. `npm run tick -- --status` shows the last
  tick and what is queued; `npm run tick -- <pass>` runs one pass of an installed module that
  has one. There is no tick without the server.

## The gate-after-analysis flow

On a lifecycle with an approval gate after the analysis (the `standard` and
`full` templates), no feature is implemented without your sign-off. To do
without it, remove the gate stage in **Settings → Workflow** (or start from
`minimal`).

1. The `feature-analyst` reads the tracker issue and the codebase and writes an
   **analysis** onto the feature record.
2. If it has blocking unknowns, it raises **questions** and moves the feature to
   the question stage (`awaiting_answers`). Otherwise it hands the feature on
   to the next stage; where that is a gate (`awaiting_approval`), the engine
   opens the pending **approval**. Both are stages where the swarm waits on you.
3. You act from the UI (see below). The intent lands in `.swarm/inbox/` and the
   **next tick** (or a `trigger`) picks it up:
   - **Answering** all open questions sends the feature back to the stage that
     asked.
   - **Approving** the gate moves it to the gate's `next` stage (`implementing`).
   - **Rejecting** the gate sends it to the gate's `back` stage (`analyzing`,
     with your note, for a re-analysis).

### Answering & approving from the UI

Everything that waits on you is in the **Inbox** (`/inbox`; the count is in
the navigation and the status strip): open questions, approval gates, test
sign-offs, failed runs that need a decision, blocked work items, and
connectors that cannot work because a secret or a variable is missing. Each
item shows what is asked on the left, and on the right what helps to decide
— the stage, the analysis or test summary or error, the last run and the
step of that run that raised it. The outcomes are on the item: **Send
answer**, **Approve** / **Reject** (with an optional note), **Sign off** /
**Send back**, **Retry**, **Resume the step**, **Move to backlog**, **Close**,
or **Open Connectors**. An item has an address (`/inbox/<item>`), and a gate
or a question is also a step of the run that raised it: the run graph shows
it as a human node that links back to the inbox item, and afterwards keeps
the answer and who gave it.

The **board** (Work) groups work items by stage — as columns, or as a
sortable list — and shows on each card the run that is working on it now
(with the line of its latest step), what waits on you (a link to the inbox
item) and the cost so far. Above it the **activity strip** has one lane per
running run on a time axis that ends at now; a lane opens its run. Open a
work item to:

- read the analysis, type answers to open questions, and submit them;
- **Approve** or **Reject** the post-analysis gate (rejection takes an optional
  note);
- see its **Hand-Offs**: every agent run it went through (each links to the
  run page), what each stage handed to the next, the gates where you
  decided, who or what moved it on, and each move back to an earlier stage;
- use **Trigger** to run a feature's next step now instead of waiting for the
  cron tick, **Stop** to pause it, or **Retry** a failed one.

The UI only **reads** `.swarm/` and **writes intents** to `.swarm/inbox/`; it
never talks to the agents directly. Your action is applied on the next tick (or
immediately if you Trigger it).

### After the merge

When every PR of a feature is merged, `pr-sync` (or the pr-manager) hands it
on to what the pull-request stage leads to. On `minimal` and `standard` that
is `done`. On `full` it is `testing`: the `release-tester` checks the merged
result, writes a manual test plan and hands on to the **sign-off**
(`awaiting_test_signoff`, opened by the engine). Approving it moves the
feature to `analyzing_metrics`: with a logs or metrics connector the
`metrics-analyst` checks production health and closes the feature; without
one the stage is skipped and the feature is `done`. To do without the metrics
check although logs or metrics are connected, remove the stage (or its agent)
in **Settings → Workflow**: a stage without an agent whose `onMissing` is
`skip` is passed the same way, with the reason on record. The tracker's final
status move is applied on the following tick.

### A stage of your own

Say every change should be looked at by a security reviewer of yours before a
pull request is opened. Two things are needed:

1. **The agent** — `agents/security-auditor.md` (or `agents/…` of a pack):
   frontmatter and a prompt. The prompt names no stage; it uses the
   placeholders the definition fills in — `{{workflowRole}}` (a paragraph
   saying which stage the agent works, where it hands on to and where it sends
   work back), `{{stage}}`, `{{nextStage}}`, `{{backStage}}`,
   `{{questionStage}}`:

   ```
   npx tsx engine/cli.ts set-stage <KEY> {{nextStage}} --by security-auditor
   ```

2. **The stage** — in **Settings → Workflow** press **Add After** on
   *Implementing*, name it, pick the agent; or in `.swarm/config.json`:

   ```json
   { "id": "security_review", "label": "Security review", "kind": "agent",
     "agent": "security-auditor", "next": "review", "back": "implementing", "retries": 2 }
   ```

   and set `"next": "security_review"` on the stage before it.

The board gets a *Security review* column, the tick starts the agent for
features in that stage, the engine lets it move a feature to `review` or back
to `implementing` and nowhere else, and after two send-backs the feature is
blocked for you instead of going round again. Give the stage a `status` to
have the tracker follow it. `npx tsx engine/cli.ts workflow --check` prints
the lifecycle in effect and exits 1 when something is wrong with it.

### Marking a feature done

Once a feature's PR work is complete you can finish it directly:

- On any card (or in its drawer) from the pull-request stage on (on the full
  template: `in_review`, `testing`, `awaiting_test_signoff`,
  `analyzing_metrics`), click **Mark done**. This
  transitions the feature to `done` and queues a tracker move to the status
  mapped for `done` (`tracker.statusMap.done`, default **"Done"**). The
  UI server immediately spawns the `tracker-sync` agent to apply it; the drawer
  shows a `<tracker>: …` badge with the sync status (`pending` → `done`/`failed`).
- CLI equivalent: `npm run engine -- finish PROJ-123`.

### Tracker integration

- **Discovery** (each tick): issues **assigned to you** enter the flow at
  `discovered`. Assigning an issue to yourself on the tracker is all it takes.
  (With the [Team backlog](#team-backlog-module-teampool) module on, discovery
  also lists the team's unassigned issues as candidates you can claim.)
- **Status sync**: whenever a feature enters a stage listed in
  `tracker.statusMap`, the engine queues a `trackerSync`; the
  `tracker-sync` agent applies it (on each tick, each pr-sync pass, and right
  after Mark done / Claim). Defaults: `analyzing` and `implementing`→In Progress,
  `in_review`→In Review, `testing`→In Production, `done`→Done,
  `canceled`→Canceled.
- **Branches & PRs**: the implementer names branches after the tracker's
  suggested branch name (`gitBranchName`), so a tracker with a code-host integration links the branch and PR to the issue; the
  pr-manager also attaches the PR URL if it's missing.
- **Closing old tasks**: **Close task** on a card, the drawer or a backlog row,
  or select several and use **Close selected**. This works from any stage. It
  moves the task to `canceled` (default, for stale or won't-do work) or `done`,
  and queues the matching tracker status (`statusMap.canceled` = "Canceled",
  `statusMap.done` = "Done"), which `tracker-sync` applies right away. Cards and
  backlog rows show how long the tracker issue has been idle, and an "older than N
  days" filter finds stale ones. Branches, worktrees and PRs are left alone;
  close PRs on the code host (or from the pull-request list, if that module is
  on). CLI: `npm run engine -- enqueue
  '{"kind":"close","key":"PROJ-5"}'`.
- **Legacy records**: records of an earlier tracker with no current issue keep
  their old key (`legacyKey`) and never sync.

The normal flow (see *After the merge*) is unchanged; **Mark done** is a shortcut for when you've
decided a feature is finished.

### Background PR jobs (automatic)

The **UI server** runs internal jobs on a timer (no external cron needed), each
firing a bounded headless agent run. They are on whenever `ui:server` is
running:

- **lifecycle tick** — a deterministic loop in the server
  (`ui/server/dispatch.ts`), the same one `/swarm-tick` asks for:
  1. one small **discovery** run (`tracker-discovery`: lists tracker issues and
     pipes them to `engine reconcile`; an agent only because external systems
     are reached through MCP);
  2. `engine apply-intents`, one `tracker-sync` run per pending tracker
     write-back, `engine next`;
  3. **one independent run per feature** that has a next agent (`step:<KEY>`,
     started with that agent's definition), at most `runs.maxConcurrentSteps`
     (default 3) at a time — the rest queue and start as runs finish, however
     they finish. Gated, blocked, terminal and leased features are never
     dispatched; a feature is dispatched once per tick.
  This is what **picks up new tracker issues** (those assigned to you — and
  the team backlog, while that module is on) and advances non-blocked features. Which agent owns which stage is the
  workflow's (`workflow.stages[].agent`). Interval: the rule `tick` (config
  `automation.rules.tick.trigger.every`; env `TICK_INTERVAL_MS` overrides; default 15m). The passes of a pack's
  modules are driven the same way: the server runs the pass sequence and
  each agent step is its own run.
- **pr-sync** (`.claude/agents/pr-sync.md`) — reconciles the `prStatus` of each
  feature in a pull-request stage (`in_review`) with the code host, hands features whose PRs are all merged on to
  what that stage leads to, and flushes every pending tracker write-back (status moves,
  claims).
- **pr-conflict-monitor** (`.claude/agents/pr-conflict-monitor.md`) — checks
  every open PR branch against its default branch; where they conflict it
  rebases in the worktree, resolves safely, re-verifies the build, and pushes
  with `--force-with-lease`. Conflicts it can't safely resolve are escalated as a
  blocking question (`awaiting_answers`).

The PR jobs default to **hourly, Monday to Friday** (`automation.schedule`, the
cadence every sync without one of its own runs at). Each is a rule of
[Automation](#automation) — its cadence, days and hours are edited in
Settings → Workflow. Override or disable any job via env vars on
the server (`0` disables it; durations accept `15m`/`1h`/`30s`/ms):

```bash
TICK_INTERVAL_MS=15m PR_SYNC_INTERVAL_MS=1h PR_CONFLICT_INTERVAL_MS=1h npm run ui:server
```

Run either on demand with the `/swarm-pr-sync` and `/swarm-pr-conflicts` slash
commands.

## Automation

What starts an agent, and who decides after it, is configuration: one
`automation` block, drawn and edited in **Settings → Workflow**. A fresh
install does automatically exactly what it always did — the lifecycle tick,
the sync jobs on their schedules, tracker status write-backs, recovery of an
interrupted run — and nothing else. Everything below is off until you switch
it on.

**Triggers** say how a thing is started. Each agent declares in its
definition (`triggers:` in its frontmatter) which kinds it supports and its
default; the config says what is in effect.

| Trigger | Starts it |
| --- | --- |
| `manual` | a person: a button, a command, a Slack action |
| `stage` | the lifecycle tick, for each item in the agent's stage |
| `schedule` | a timer: `every`, optionally `days` of the week and an `hours` window in a named time zone |
| `after` | another job or agent finishing successfully — optionally once for each item that run newly listed (`items: "new"`), or changed |
| `event` | something that happened in the swarm: an item entered a stage, a review was requested, a pull request's checks failed / it got conflicts / it was approved / merged, a backlog candidate appeared, a question was answered, a gate was decided, a run failed — with filters (repositories, authors, labels, tracker status category, asked of me or of my team, size) |
| `webhook` | a signed `POST /api/hooks/<id>` |
| `slack` | a message that matches a pattern, or an argument of `/swarm`, from you (Slack bot module) |

**Guards** on any rule: `maxPerHour`, `maxPerDay`, `dailyBudgetUsd`, a
`singleFlight` key, `quietHours`, and **dry run** — the rule records what it
would have started or decided and does nothing.

**Decisions** are the points where a person decides today. Each can be given
a policy over the structured result the swarm already has:

| Decision | Automatic when | Undo |
| --- | --- | --- |
| `gate:<stage>` — approve a gate | no question is open and the analysis is within the policy (`maxRisk`, `maxSize`, `maxRepos`, `labels`) | yes: back to the gate, pending |
| `signoff:<stage>` — sign off a test stage | the last run of the release test is a pass (a run that is still going is not a result, and the report of the tests before the pull request does not count) | yes |
| `review.post` — post a review draft | the reviewer's own verdict is to approve and no finding has a blocking severity (default blocker, major): posted as an approval, or an approval with the minor comments. A draft whose verdict is "comment" is left for you unless the policy lists it (`"verdicts": ["approve", "comment"]`). Never a request for changes unless `allowRequestChanges`; never on your own pull request, a draft pull request, a stale draft or one whose pull request moved since — and never when one of those cannot be told (set `identity.codeHostLogin`) | no: a posted review cannot be taken back |
| `backlog.claim` — claim a backlog candidate | it matches the filter (`labels`, `teams`, `maxPriority`, `maxEstimate` — the tracker's estimate) and fewer than `maxInProgress` items are in progress | yes, until work on it starts |
| `pr.update-branch`, `pr.rebase`, `pr.fix-checks`, `pr.address-review` — the actions of **My pull requests** | the pull request is in the matching state and within the policy (`repos`, `labels`, `maxChangedLines` — a pull request whose size is not known does not pass a size limit); once per head commit. `pr.update-branch` (a branch that is only behind) is on by default, as before | no: it pushes |
| tracker status write-backs (`tracker-sync`) | always, as before — set the rule to **ask first** and each write-back waits in the Inbox for your confirmation; until you say yes no job writes it (not the next pull-request sync either), and one you dismiss is not written | — |

A missing fact never passes a condition, and any decision rule can be set to
**ask first**: when its policy holds, the item goes to the Inbox with the
facts and waits for your yes instead of being done.

A rule that acts outside the swarm without you (posts on the code host,
pushes, claims in the tracker) must be confirmed when it is saved: the editor
states in plain words what will happen, and the API refuses the rule without
`confirmOutward: true`. A dry run needs no confirmation. The confirmation is
this machine's: it is kept in `config.local.json` (`automation.consent`, a
fingerprint of the rule you confirmed), never in the profile. A profile you
import or pull from a repository can therefore bring such a rule but cannot
switch it on — it is listed as not in effect until you confirm it here, and
again after its trigger or policy changes. The same goes for what a pack
brings: nothing of a pack that acts outside the swarm runs or decides until
you switch it on and confirm it.

Every automatic decision is written to the audit log and to the item's
history as made by the rule (`automation:<rule id>`), with the facts it
evaluated. The Inbox lists them under **Done automatically** (for
`automation.keepDone`, default 24h) with **Undo** where it can be undone and
"cannot be undone" where it cannot. **Why didn't it run?** (the side panel,
`GET /api/automation/rules/<id>/explain`, `engine automation explain`) lists
each condition with its value.

**Pause automation** — in Settings → Workflow, in the Inbox header, or
`/swarm automation pause` — stops every automatic start and decision at once;
what you start yourself still runs. Each rule has its own switch, and a rule
that fails `automation.failuresToPause` times in a row (default 3) pauses
itself and raises an Inbox item.

### In the Workflow editor

Settings → Workflow shows it on the lifecycle's own canvas: each stage an
agent works carries a badge for how it is started (`tick`, `manual`), each
gate and sign-off says `person` or `policy` with the policy in words. Under
the lifecycle, on the same canvas, **Automations** shows everything that is
not a lifecycle stage — syncs, reviewers, pull-request helpers, discovery,
write-backs, and what a pack brings — grouped by module, with arrows for
what runs after what, so the way from a timer or an event to an action
outside is one picture:

```
every 10m → review-requests-sync → pr-reviewer → [policy: post the review] → review-poster
```

Modules that are off are not shown. Selecting a box opens, in the panel
beside the canvas, its trigger, its limits, the policy after it, a dry-run
switch, the last runs it started and "Why didn't it run?" (the List view
has the same as a lane of chips and a dialog). The switch that pauses all
automation and the shared schedule are under the canvas. The Runs list and the run page say
what started each run: you, the tick, a schedule, "after X", an event, a
webhook, Slack — and the rule.

### Recipes

The same three can be set up in the editor; this is what it writes
(`automation.rules` in `.swarm/config.json`).

**1. Pick up review requests by themselves.** With the Review requests module
on, the sync already runs every 10 minutes. Let the reviewer run right after
it, once for each request that is new:

```json
"pr-reviewer": {
  "enabled": true,
  "target": "pr-reviewer",
  "trigger": { "kind": "after", "of": ["review-requests-sync"], "items": "new" },
  "guards": { "maxPerHour": 6, "dailyBudgetUsd": 5 }
}
```

Only what the sync lists for the first time is reviewed — switching it on
does not review the whole backlog (`"items": "all"` does). The drafts wait
for you in the Review requests tab, as before. Requests asked of you only,
not of your team: use the event instead —
`"trigger": { "kind": "event", "event": "review.requested", "filter": { "requestedFrom": ["me"] } }`.

**2. Ticket status updates.** These are automatic already: a stage change
queues a tracker write-back (`tracker.statusMap`) and the rule `tracker-sync`
writes it. To confirm each one first:

```json
"tracker-sync": { "ask": true }
```

Each write-back then waits in the Inbox: **Do It** writes it, **Dismiss**
drops it. Nothing else writes it in the meantime — the sync jobs that flush
pending write-backs only see the ones you released.

**3. Approve automatically when the review finds nothing major.** Give the
decision after the reviewer a policy:

```json
"review.post": {
  "enabled": true,
  "target": "review.post",
  "policy": { "post": "approve", "authors": ["a-colleague"], "maxChangedLines": 400 }
}
```

Save it in Settings → Workflow (the decision after the reviewer), where you
confirm what it will do; written into the file by hand it is not in effect
until you confirm it there. A draft the reviewer approved, with no blocker
and no major finding, is posted as an approval
(`"post": "approve-with-comments"` posts the minor findings with it);
anything else is left for you — a draft whose verdict is "comment" included,
unless you add `"verdicts": ["approve", "comment"]`. Add `"ask": true` to
have each one wait in the Inbox for your yes. `authors`, `repos`, `maxChangedLines` and
`requestedFrom` narrow it. Try it with `"dryRun": true` first: the Inbox and
`GET /api/automation/log?outcome=dry-run` show what it would have posted.

### Webhooks

Settings → Workflow → a rule → trigger **Webhook** creates a hook
(`POST /api/automation/hooks`) and shows its URL and its secret **once**; the
secret is kept in the swarm's secret store and is never returned again
(rotate it to get a new one). A call must carry:

- `x-swarm-timestamp` — the time in seconds; calls more than five minutes off
  are refused;
- with `auth: "hmac"`: `x-swarm-signature: sha256=<hex>` — the HMAC-SHA256 of
  `<timestamp>.<body>` with the secret; with `auth: "bearer"`:
  `Authorization: Bearer <secret>`;
- `x-swarm-delivery` — an id that differs for every call (required with
  bearer); a repeated delivery is refused (409);
- a JSON body. The hook's `map` names the fields that hold the work item's
  key, the repository and the pull request number (`"pull_request.number"`).

```bash
ts=$(date +%s); body='{"repository":"acme/app","number":12}'
sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$HOOK_SECRET" -hex | sed 's/^.* //')
curl -X POST http://127.0.0.1:7717/api/hooks/ci -H 'content-type: application/json' \
  -H "x-swarm-timestamp: $ts" -H "x-swarm-signature: sha256=$sig" -d "$body"
```

A hook takes 30 authenticated calls a minute. A call that is not
authenticated is answered `401` whatever else is wrong with it, the same for
a hook that exists and one that does not, and such calls are limited apart
(30 a minute per hook id asked for, then `429`) — they do not use up the sender's
limit. A delivery is remembered across restarts. No hook exists until you create one. The server listens on
localhost; to let a service outside reach a hook, put a reverse proxy in
front that forwards **only** that path, and name the public host in
`SWARM_ALLOWED_HOSTS` (the server refuses a `Host` it does not know):

```nginx
location /api/hooks/ {
  limit_except POST { deny all; }
  proxy_pass http://127.0.0.1:7717;
}
# everything else: return 404
```

### CLI

```bash
npm run engine -- automation list              # every rule in effect, in words; what is paused
npm run engine -- automation explain review.post acme/app#12   # each condition and its value
npm run engine -- automation pause             # everything (config automation.paused)
npm run engine -- automation pause pr-reviewer # one rule
npm run engine -- automation resume [<rule>]
```

## Optional modules

The core is the lifecycle: issues assigned to you, analysed, gated,
implemented, reviewed, tested, opened as pull requests (`pr-manager`), kept in
step with the code host (`pr-sync`, `pr-conflict-monitor`) and the tracker
(`tracker-sync`), through to done. Everything below is a module: **off on a
new installation**, switched on in **Settings → Modules** (or ticked in the
setup wizard), effective after a restart.

| Module (`modules.<id>.enabled`) | What it adds | Config |
| --- | --- | --- |
| `teamPool` — Team backlog | a **Team backlog** view under Work: the team's unassigned issues as candidates to claim, add by key, a read-only pull-request check | `tracker.pool`, rules `pool-pr-check`, `backlog.claim` |
| `myPullRequests` — My pull requests | a list of every open pull request you authored, with `pr-doctor` actions, auto update-branch and alerts | `prs`, rules `my-prs-sync`, `my-prs-status`, `pr.*` |
| `reviewRequests` — Review requests | pull requests waiting for your review, drafted reviews you approve before they are posted, questions about a pull request | `reviews`, rules `review-requests-sync`, `pr-reviewer`, `review.post` |
| `slack` — Slack bot | the swarm in a Slack DM | Settings → Slack (two tokens and your Slack user) |

While a module is off nothing of it exists: no navigation entry or screen, no
route (its addresses answer 404), no timer, its agents and commands are not
rendered and cannot be launched, its intents are refused (`claim` and
`dismiss` belong to the team backlog), its schedules and config block are in
neither the Settings page nor the answers of `/api/settings` and
`/api/schedules` (the stored values stay in the file, untouched by a save),
the Slack bot offers nothing of it, and its client code and styles are not
loaded (each module's screen is a chunk of its own). "Off" means the running
server: a module switched on in Settings appears after the restart, and not
before. The lifecycle does not depend on any of them — the end-to-end
test takes an issue from discovery to done with every module off.

An installation from before these were modules keeps them: the config
migration to version 3 switches `teamPool`, `myPullRequests` and
`reviewRequests` on (see [Configuration files](#configuration-files)).

### Team backlog (module `teamPool`)

With the module on, discovery also lists the issues of the **team backlog**
(`tracker.pool` — the listed teams' triage/backlog/unstarted issues, not
assigned to you). They appear as `candidate`s in **Work → Team backlog**.
**Claim** one to assign it to you on the tracker and start the flow;
**Dismiss** hides it. Candidates that leave the backlog are pruned.

- **Filters**: tracker project (epic), owner (unassigned, assigned to
  others, or a person), PR status, and a **⚠ Work started, unassigned** chip.
- **Refresh from tracker** re-fetches the backlog and your own issues
  (discovery only; no agents are dispatched).
- **Add by ID**: type any tracker issue key (e.g. `PLAT-512`), even one from
  a team outside the backlog, and a small read-only agent fetches it as a
  candidate marked **Added by ID**. Claim it like any other. Refreshes never
  prune these; dismiss or delete them yourself.
- **Check PRs** runs `pool-pr-check`, which is read-only. It searches the code
  host for PRs mentioning each task's key and falls back to the tracker's PR
  attachments. That surfaces tasks someone started without being assigned
  on the tracker, or ones you opened a PR for and never claimed. The tick also
  runs it after discovery.

The buttons answer with what happened: started, already running, or — when
the agent could not be started — why (for example the capability no connector
provides).

With the module off, discovery reports assigned issues only, the engine
leaves a backlog issue out even if one is handed to it (`engine/cli.ts
reconcile` says so), and `claim` / `dismiss` are refused by the server and by
the engine: what the engine does with candidates is the module's own file
(`engine/team-pool.ts`), loaded only while it is on. Candidates already stored stay in the store, off the
board, and are there again when the module is switched back on.

### Review requests (module `reviewRequests`)

The **Review requests** tab lists the pull requests waiting for your review —
requested from you, or from your team. `review-requests-sync` keeps the list
(every 10 minutes: the rule `review-requests-sync`), `pr-reviewer` drafts a review for one (findings you
can edit, drop or keep), and nothing reaches the code host until you approve:
`review-poster` then posts exactly the draft you saw. Both steps can be made
automatic — the reviewer right after the sync, the post by a policy — in
[Automation](#automation); neither is on a fresh install. **Ask** puts a question
about a pull request to `pr-explainer`. State lives in `.swarm/reviews/`, and
the CLI is `npx tsx engine/reviews-cli.ts`.

### My pull requests (module `myPullRequests`)

The **My pull requests** tab lists every open GitHub PR you authored, across all repos. Each one
shows its CI checks, merge state (clean, behind, conflicting, blocked), review
decision and unresolved threads, plus its tracker key and swarm feature when it
has them. PRs that need attention sort first.

Per PR you can ask an agent (`pr-doctor`) to:

| Action | What happens |
|---|---|
| **Update branch** | GitHub merges the base into the head (no local checkout) |
| **Rebase** | Local worktree rebase onto the base, conflicts resolved, re-verified, pushed with `--force-with-lease` |
| **Fix checks** | Reads the failing CI logs, reproduces and fixes locally, pushes; re-runs once if the failure is clearly flaky |
| **Address review** | Makes the actionable review changes and pushes them, then replies "Fixed in `<sha>`" and **resolves** each thread it fixed. Questions and disagreements stay open and are listed back to you. Add "don't resolve" in the guidance to skip that |
| **Close PR** | Closes the PR on GitHub, optionally with a closing comment. Nothing is merged and the branch is kept |
| **Instruct…** | Any free-form instruction, scoped to that PR |

PRs closed or merged in the last 30 days stay listed but hidden. Toggle
**Show closed** to see them.

Guardrails: the agent only pushes to the PR's head branch. It never merges,
never pushes to the base, closes a PR only via the Close button, never touches a fork, and never works in a
checkout with uncommitted changes. It stops at `needs_you` when a decision is
yours. Actions on the same PR run one at a time; each has a live activity log
and a recorded result.

**Auto update-branch:** when the *only* thing between a PR and a merge is
being behind its base, the server queues **Update branch** on its own. "Only"
means open, not a draft, checks green, approved (or no review requested), and
GitHub reporting `behind`. The update is GitHub merging the base in: no rebase,
no force-push. Safeguards:
- at most once every 30 minutes per PR;
- never while another action is running on that PR;
- if an update fails (e.g. conflicts), auto-update **pauses** for that PR and
  you get a notification. It resumes when you click Resume or push a new
  commit.

Each PR has its own on/off switch, and `AUTO_UPDATE_BRANCH=0` turns the feature
off everywhere.

**Status polling and failure alerts:** a lightweight `my-prs-status` agent
re-reads every open PR's head commit, checks, mergeability and reviews **every
3 minutes** (`MY_PRS_STATUS_INTERVAL_MS`). It's read-only and runs on Haiku
(`MY_PRS_STATUS_MODEL`). The full `my-prs-sync` still runs every 10 minutes for
new PRs and review threads. The server alerts on **bad-news transitions**,
through a desktop notification (macOS and Linux), an in-app toast and a browser notification:
- ❌ checks failed, naming the failing jobs; it alerts again when a new commit
  fails too;
- ⚠ conflicts appeared;
- ✋ changes requested.

Both refresh timers are scheduled from the snapshot's own timestamps, so a
server restart doesn't delay them.

**Ready-to-merge alerts:** when a PR *becomes* ready to merge, the server sends
a **desktop notification** (macOS; Linux with `notify-send`). Ready means
open, not a draft, checks green, no changes requested, and merge state clean.
The notification shows even with the browser closed. On macOS, with
`terminal-notifier` installed, clicking it opens the PR. The open UI also shows a toast and, if you enable it, a browser
notification. Each PR notifies once per head commit, so a new push that goes
green again re-notifies. `NOTIFY_PR_READY=0` turns off the desktop notification.
Alerts arrive at the speed of the sync, by default within about 10 minutes.

The list refreshes on the rule `my-prs-sync` (the shared sync cadence unless it is given its own; env `MY_PRS_INTERVAL_MS`; `0` disables) or
when you click **Refresh**. `/swarm-prs` does the same from the CLI.
State lives in `.swarm/prs/`, and the CLI is `npx tsx engine/prs-cli.ts`.

## Testing before the PR

On a lifecycle with the `verifying` stage (the full template), after internal code review the feature enters it and the
**testing-agent** (`.claude/agents/testing-agent.md`) tests the branch across
four layers, re-running all of them each round:

| Layer | How |
|---|---|
| unit / integration | The repo's own runner in the feature's worktree (changed modules first, then the suite). |
| e2e | An **ephemeral test environment** built from the branch, when a provider is configured (`testing.ephemeralEnv`, capability `testenv.provision`): created, upgraded between rounds, deleted after the final verdict. Otherwise the local stack from the worktree. |
| UI | Headless Chrome through the project's `browser` MCP (`.mcp.json`, chrome-devtools-mcp pinned to 1.2.0 so it runs from the npm cache): click through the flow, screenshots, console and network errors. |

Every case is recorded with evidence — API response, log lines, screenshot,
command output — via `engine/cli.ts test-case`; a pass or fail without
evidence is rejected. Something that couldn't run here is `blocked`, never a
pass. The engine computes the round's verdict and moves the feature:

- **pass / partial** (partial = some layers blocked or skipped) → `in_review`; the pr-manager adds a short Testing section to the PR.
- **fail** → back to `implementing` with a bug report; the fix goes through code review and a new round runs. After `testing.maxIterations` failing rounds (default 3) → `blocked`.
- **nothing could run** → `blocked`.

**Run Tests on an open PR.** Features already in PR review (`in_review`) get a
**Run Tests** button (card and drawer). It runs one on-demand round
(`POST /api/features/:key/test`) without leaving `in_review`, so pr-sync and
the conflict monitor keep watching the PR. The agent tests the PR head in a
throwaway worktree, so a rebase mid-run can't change the code under test. A pass
just attaches the report; a fail sends the bug report to the implementer, who
pushes the fix to the PR branch.

The report — rounds, per-layer counts, every case with its evidence, the bug
reports, coverage per acceptance criterion and what to check by hand — is in
the feature drawer (**Test Report**), as a markdown download, and via
`npm run engine -- test-report <KEY>`. Evidence files live under
`.swarm/evidence/<KEY>/<round>/`. The Slack bot DMs you each finished round.

Settings (`.swarm/config.json` → `testing`): `maxIterations` (3) and
`ephemeralEnv` — `{provider, enabled (true — let the agent create/upgrade
environments), keep (false — keep it after the final verdict)}`. The provider
is a name; how to provision one is in the usage notes of the connector that
provides `testenv.provision`.

## Runs

**Runs** (the Agents tab of earlier versions; `#agents/<runId>` links still
open the run) shows every agent run the UI server starts:
- **lifecycle steps:** analyst, implementer, reviewer, pr-manager, tester,
  metrics;
- **side runs:** answering your questions, carrying out your instructions,
  tracker syncs;
- **background jobs:** tick, PR sync, conflict monitor, and the jobs of the
  modules that are on (the pull-request list's sync and status poll and its
  `pr-doctor` actions, the backlog's PR check, review syncs, a pack module's passes).

For each one you see what's **running now**, what it's for (a work item, a
pull request, an item of a module, or nothing in particular), its model and elapsed time, plus **Open Run** and **Stop**.
Below that is a **history** with outcomes. Runs are recorded in
`.swarm/runs.json` (the last 300), with logs in `.swarm/logs/run-<id>.log`.
Agent processes survive server restarts and are re-adopted on boot, so one
can't be launched twice. Every specialist the tick starts is a run of its own
here, with its own log, cost and Stop. A run that ends without a final result (killed, crashed, machine
asleep, disk full) or with a transient API or network error is shown as
**Interrupted**, and hovering shows why.

Each run also has a **trace**: its log as one normalised event stream (model
turns, tool calls paired with their results, sub-agents, annotations), the
same for both harnesses, with secrets redacted — `GET /api/runs/<id>/trace`
and a live stream at `/api/runs/<id>/trace/stream`. The run's **Log** view
and the reason a run ended with are redacted the same way. Traces are kept under
`.swarm/traces/` for the newest `runs.traces.maxRuns` runs (default 300) and
`runs.traces.maxAgeDays` days (default 30), and rebuilt from the run's log
when an older run is opened. See *Run traces* in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Opening a run (`/runs/<runId>`) shows the **run page**, with every exchange
between the agent, its model and its tools:
- a **header**: agent, harness, model, status, duration, tokens by type,
  cost (with "partial" or "unknown" when that is what it is), turns, tool
  calls, the work item, links to the runs it recovers or took over from, and
  the session it resumed (with a link to that session's earlier run when
  the run list has it);
- the **Graph** (`G`): the agent with its model and connectors, then the
  chain as it ran — a model turn, the tool calls it made, the next turn —
  with sub-agents as lanes that open on request. **Aggregated** shows one
  node per model, connector and tool with call counts, time and failures
  (the default above 150 steps); **Expanded** shows every call. Drag to pan,
  Ctrl/Cmd + wheel to zoom, **Fit** to see all of it (however long the
  chain: below 10% it is the shape of the run, not its text). From the keyboard, Tab
  reaches one node; the arrow keys move from node to node (the view pans to
  keep it in sight), Home and End go to the first and last, Enter selects,
  Shift + arrow pans, `+` `-` zoom and `0` fits. Steps the graph has no node
  for (notes, a result whose call is not in the log) are counted in a line
  above it that leads to the timeline, which has them all;
- the **Timeline** (`T`): the same steps as a tree with a bar each on a time
  axis, and duration, tokens and cost rolled up to parents. Arrow keys move
  through it; Right and Left open and close a parent;
- the **inspector** (`D` hides it) for the selected step: for a model turn
  the prompt as sent (where the log has it), the response, the reasoning if
  the harness exposes it, tokens and cost; for a tool call the tool, its
  connector, the input — kept when the call failed — the result or error and
  the duration. Everything can be copied; a payload cut for size is loaded
  whole on request; **Raw events** shows the trace events behind the step;
- **search and filters** (`/`): text, tool, connector, errors only. Enter
  and Shift+Enter step through the matches;
- **Log**: the run's log as before, with the path of the file.

A running run is followed live: new steps appear as they happen, the model's
partial output is shown as it arrives, and the view keeps the latest step in
sight until you scroll or select something (**Follow** takes it up again).
If the live stream breaks, the page says "Reconnecting…" and tries again
after 1, 2, 4, 8 and then every 15 seconds, until the stream delivers again.
A screen that fails to draw shows a message with **Try again** in its own
place; the navigation and the other screens keep working.
The selected step is part of the address (`/runs/<runId>?node=<step>`), so a
link opens the run at that step.

**Stop, Resume, Retry.** The run page's header has **Stop** for a run that
is going; **Resume** for an interrupted lifecycle step, where the run's
harness can continue a session (see *Recovering interrupted runs*); and
**Retry** when the run ended short and its work item is failed or blocked.
A control that cannot be used right now is shown switched off and says why.
There is no box for sending a message into a running run: neither harness
can take one.

**Compare.** *Compare* puts the run beside another run of the same agent
(`/runs/compare?a=<id>&b=<id>`): status, harness, model, duration, tokens by
kind, cost, turns, tool calls and failures, with the difference of B against
A, and the tool mix of each. No difference is given for a cost that is
unknown or partial.

**Export.** *Export JSON* downloads the whole trace as one file
(`GET /api/runs/<id>/trace/export`; `?blobs=1` adds the payloads that were
too large to keep inline). The file is what the swarm stored: secrets were
removed when the trace was written, and are not in it.

Usage and the cost explorer are under **Insights**. Press **Ctrl/Cmd-K**
anywhere to jump to a run, a work item or a settings section. The theme
follows the system; change it in the status strip or Settings → Appearance,
where a compact density can be chosen too.

## Recovering interrupted runs

The feature-analyst and feature-implementer can pick up where they stopped
after an interruption, instead of leaving the feature stuck in
`analyzing`/`implementing` or starting over.

- **Lease.** When an agent starts working a feature it takes a lease
  (`engine lease`). The lease ties the feature to the run (`SWARM_RUN_ID`).
  While that run is alive, `next` reports the feature as *in progress*, so
  the tick doesn't dispatch a second agent onto it. A second agent that tries
  anyway gets exit code 2 and stops.
- **Checkpoints.** At each step boundary the agent records a checkpoint with
  a short note (`engine checkpoint`). The analyst saves its research to
  `analysisDraft` as it goes. The implementer commits WIP locally
  (`wip(<KEY>): …`) and folds those commits into clean ones before pushing.
- **Recovery sweeper.** Every minute the server looks for features whose
  lease holder died before the step finished. After a backoff (2, 10 and
  30 minutes by default) it starts a recovery run, in one of two ways:
  - **resume**: it continues the interrupted run's own Claude Code session
    (`claude --resume`), so the agent keeps its whole context and only
    re-checks the last action it took;
  - **fresh**: it starts a new run briefed with the checkpoints and the end
    of the interrupted run's log. This is used when the session can't be
    resumed: the transcript is gone, or a resume already failed once.

  Either way the agent first re-checks the real state: the feature record
  and, for code, each worktree's `git status` and unpushed commits. It never
  discards uncommitted work.
- **Limits.** Each interrupted step gets 3 attempts. After that the feature
  goes to `failed` with the reason, and **Retry** gives it a fresh budget.
  A run you **Stop** is never resumed. No recovery run starts while the disk
  has less than 3 GB free. Without a lease, only step runs interrupted in the
  last 24 hours are considered, so old history is never woken up.

Cards and the drawer show the state ("Interrupted · resumes in 4m",
"Recovering 2/3") and have a **Resume Now** button that skips the backoff.
The drawer's **Progress & Recovery** section lists the checkpoints. To tune
the behaviour, add a `recovery` block to `.swarm/config.json` (defaults shown):

```json
"recovery": { "maxAttempts": 3, "backoffMinutes": [2, 10, 30], "minFreeDiskGb": 3 }
```

Whether an interrupted run is resumed without you is the automation rule
`recovery` (Settings → Workflow; `automation.rules.recovery.enabled` in the
config, on by default). With the rule off, interruptions are still detected
and shown, but nothing resumes until you click **Resume Now**. The earlier
key `recovery.auto` is not read any more: a config that has it is migrated to
the rule.

## Repos tab

The **Repos** tab lists the repos the swarm may work in (`config.projects`). For
each one it shows:
- whether the local checkout is OK, missing, not a git repo, or absent
  (GitHub only);
- the GitHub repo, the local path, and the checked-out branch versus the
  default branch;
- the unfinished features touching it (click one to open it), plus a count of
  finished ones.

**Add Repo** needs only a local path. The name defaults to the folder name and
the GitHub `owner/repo` to the checkout's `origin` remote. A description is
optional but helps the analyst decide which repos a feature touches. **Remove**
only unregisters the repo; the checkout is untouched. If unfinished features
still use the repo you are asked to confirm, and their worktrees and PRs are
left alone. Changes go to `.swarm/config.json` (the checkout path to
`.swarm/config.local.json`), and agents see them on their next run.

CLI equivalents:

```bash
npm run engine -- repos
npm run engine -- repo-add --name shop-api --path /abs/path --repo acme/shop-api --description "..."
npm run engine -- repo-remove shop-api [--force]
```

## Harnesses

A harness is the agent CLI a run is executed with. Two are supported: Claude
Code (`claude-code`, the default) and the OpenAI Codex CLI (`codex`).
**Settings → Harnesses** shows which are installed, what each can do, and
holds the choices below (config keys in brackets):

- **Default** (`harness.default`) and **Fallbacks** (`harness.fallbacks`): the
  harness every agent runs on, and what is tried after it.
- **Per agent** (`harness.agents.<agent>` = `{ harness, fallbacks }`). An agent
  definition can also carry `harness:` and `fallbacks:` in its frontmatter;
  the config wins.
- **Model per tier** (`harnesses.<id>.tiers`). Agents name a tier (fast,
  standard, reasoning), never a model.
- **Prices** (`harnesses.<id>.prices`) for a harness that reports tokens but
  not cost, in USD per million tokens. Codex needs this for cost figures and
  for the budget to mean anything.
- **Sandbox** (`harnesses.codex.sandbox`), default by the agent's abilities.

A harness is skipped for an agent when its CLI is not installed or it lacks
what the agent needs (an agent that hands work to sub-agents only runs on a
harness with native sub-agents — Claude Code). When a run ends on a transient
failure (rate limit, outage) the next harness of the agent's fallbacks takes
the task over as a fresh, briefed run; a session is never resumed on another
harness. Runs shows the harness of every run.

What differs on Codex, and is shown per agent in Agent Settings:

- **Tool isolation is weaker.** Connector tools are limited per connector,
  but Codex has no allowlist for its built-in shell and file tools: those are
  bounded by its sandbox.
- **The swarm enforces the limits.** Codex has no cost cap: the server stops
  a run when the cost computed from its tokens and the price table passes
  the budget, and at a wall-clock limit (`runs.timeoutMinutes`, 120 minutes
  by default on such a harness). Codex reports usage per completed turn, so
  inside a turn the cost is an estimate from the size of the run's log — a
  floor, marked "estimated" when a run is stopped on it. A run stopped at a
  limit is not resumed: its feature fails with the reason; raise the limit
  and Retry.
- **Connector credentials are in the CLI's environment.** Never on its
  command line (unless you put one in a URL or an argument), but in
  variables named `SWARM_MCP_*`. The run tells Codex to keep those out of
  the commands the model runs (`shell_environment_policy.exclude`); that
  rests on the documentation and was not confirmed against a CLI.
- **Not verified against the CLI.** The Codex adapter was written from the
  public documentation; the CLI was not installed at the time. The header of
  `ui/server/harness/codex.ts` lists every capability with its source and
  what is unknown. Try it with one low-risk agent first.

## Models and cost

Each agent names a model tier; the harness's tier map (Settings → Harnesses)
turns it into a model. Usage and cost per agent are in the Insights → Usage and
Cost Explorer views. With the default Claude Code map, the mechanical jobs
run on the cheaper tiers:

| Agent | Model | Override |
|---|---|---|
| TrackerSync | Haiku | `TRACKER_SYNC_MODEL` |
| MyPrsStatus (every 3 min) | Haiku | `MY_PRS_STATUS_MODEL` |
| MyPrsSync (every 10 min) | Sonnet | `MY_PRS_SYNC_MODEL`, `MY_PRS_INTERVAL_MS` |
| ReviewRequestsSync, ReviewPoster | Haiku | agent `model:` frontmatter |

Judgement-heavy agents (FeatureAnalyst, FeatureImplementer, CodeReviewer,
PrDoctor, PrReviewer) stay on the default model. The model is set
in two places: the agent file's `model:` line (used for subagents) and the
server's `--model` (used for headless runs, which ignore the agent file).

## Slack app

Use the swarm from your phone. A small bot (`slack/`, no npm dependencies) connects to Slack over **Socket Mode**, which is outbound only: no public URL and no open port. It DMs you when something needs you:
- questions, approvals, sign-offs, failures
- PR alerts (with the pull-request list module on)
- review requests and review drafts that are ready (with the review requests
  module on)

You act with buttons, and `/swarm status | inbox | prs | reviews | review <repo#n> | trigger <KEY> | refresh | mute | automation [pause|resume]` covers the rest. A message or a `/swarm` argument can also start a rule ([Automation](#automation), trigger `slack`).

- Every action goes through this UI server's API, so the same guards apply. Only the configured Slack user can use the bot.
- Anything that changes state asks you to confirm. Posting a review shows exactly what will be posted.

Setup, in the control panel: switch the **Slack bot** module on (Settings → Modules), then open **Settings → Slack** (the setup wizard offers the same form as an optional last step). The page shows the app manifest with a Copy button, takes the two tokens and your Slack member id or email, and has a **Test** button that signs in to Slack and reports the bot, the workspace and the user it found — or Slack's error and what it means. The tokens are kept in the swarm's secret store (never in the config file, never returned by the API); the config holds `slack: { user, botToken: "${secret:slack-bot}", appToken: "${secret:slack-app}" }`. With `npm start` running, saving starts the bot within a few seconds and a changed token makes it sign in again — no restart; the page and the module list show whether the bot runs and is connected.

Alternatives: the environment variables `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` and `SLACK_USER_ID` / `SLACK_USER_EMAIL` (they win over the settings, and the page says "set by the environment"), or a `slack/.env` file (see [`slack/.env.example`](slack/.env.example)), which Settings → Slack can import. Without `npm start`, run `npm run slack` while `npm run ui:server` is running. The full guide is in [slack/README.md](slack/README.md). To test without Slack, run `npm run slack:selftest`.

## Troubleshooting

- **Connector auth / "MCP not connected".** Polling, PRs, and tests all go through
  the configured connectors. Open **Settings → Connectors** and press **Test**;
  if a server isn't connected or needs auth, fix that, then re-run `/swarm-tick`.
  A tick that silently does nothing is almost always an unauthenticated connector.
- **No features appear.** Confirm `tracker` in `.swarm/config.json`
  (team names must match the tracker exactly) and that issues are assigned to you
  (or, with the team backlog module on, in the backlog's teams), that the tracker connector is authenticated, and that a
  tick has run (`/swarm-tick`). Features live in `.swarm/features/*.json`.
- **UI shows nothing / can't connect.** Make sure `npm start` (or both
  `npm run ui:server` and `npm run ui:client`) is running and that you opened
  the address `npm start` printed (5173 unless that port was taken). "This swarm
  is already running" from `npm start` means it is — open the address it
  names, or stop it first; "port … is in use" names what holds a port you
  chose, and a free one to use instead. The
  server reads `.swarm/` relative to the repo root — start it from there.
- **Nothing advances.** Non-blocked features advance on each tick; blocked ones
  wait on you. Check the feature's `stage` and `history`/`logs` in the UI, or
  inspect a record directly: `npm run engine -- feature PROJ-123`.
- **Project errors.** Every project's path must lead to a valid checkout
  (absolute, relative to the data directory, or with `~` / `${VAR}`). The
  **Repos** tab flags missing paths and non-git folders.

## Engine CLI

The engine is a thin CLI over the state store (full contract in
`engine/cli.ts`). Run commands from the repo root:

```bash
npm run engine -- features            # all feature records as JSON
npm run engine -- feature PROJ-123   # one feature
npm run engine -- next                # next agent per non-blocked feature
npm run engine -- workflow --check    # the lifecycle in effect, where each stage leads, what is wrong with it
npm run engine -- set-stage PROJ-123 implementing --by you --force   # a person's move to any stage of the workflow
npm run engine -- apply-intents       # drain .swarm/inbox and apply
npm run engine -- tracker-pending     # queued tracker write-backs
npm run engine -- finish PROJ-123    # mark done + queue tracker done-status sync
npm run engine -- delete PROJ-123    # remove a done feature's (or candidate's) record
npm run engine -- rekey OLD-1 PROJ-2  # rename a record (migration)
npm run engine -- lease PROJ-123 --agent feature-implementer   # claim for this run (exit 2 = taken)
npm run engine -- checkpoint PROJ-123 verified --repo shop-api --note "tests green"
npm run engine -- release PROJ-123   # drop this run's lease
npm run engine -- automation list     # the automation rules in effect (also: explain, pause, resume)
```

## Tests

```bash
npm test             # typecheck of the tests, core tests, the tests of installed packs, end-to-end
npm run typecheck && npx tsc --noEmit -p ui/server && npm --prefix ui/client run build
```

The tests need no network and start no real agent: `npm run test:e2e` clones
the committed tree — the demo pack found in its packs folder and enabled
nowhere — sets a blank installation up through the
API against stand-in MCP servers, and takes one issue from discovery to done
on each of the three lifecycle templates and on a lifecycle with a stage and
an agent the core does not know — with every optional module off — with a scripted stand-in for the harness CLIs; it then runs the quick start
above (`npm start`) in a clean clone. They never use ports 7717 or 5173.

## Licence

MIT — see [LICENSE](LICENSE).
