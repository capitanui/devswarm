# Writing a pack

A **pack** is a directory under `packs/` that holds everything
specific to one company, one team or one installation, so that none of it has
to be in the core:

- agents and commands of its own;
- text added to the prompts of core agents (fragments);
- extra capabilities and abilities for core agents;
- connector presets (for instance a company's MCP gateway);
- optional modules: config block, engine CLI, server routes and jobs, client
  tabs;
- test-environment providers;
- an example profile, and its own tests.

**The packs folder is where packs are found.** Every directory under `packs/`
that has a `pack.ts` is a pack of this checkout — found by itself at the next
start, with nothing to register — and is listed in **Settings → Modules →
Packs** and by `npx tsx engine/cli.ts pack list`, with what it brings (its
modules and agents) and where it came from: *shipped with the swarm* or
*installed on this machine*. A pack that is found does nothing until it is
enabled in the config (`packs: ["<name>"]`, or ticking it under **Settings →
Modules → Packs**); a fresh install enables none. The core never names a
pack: it finds packs through one generated file, `packs/index.ts`.

One pack ships in the folder: the demo pack, `packs/hello-world`. It is there
to be looked at, switched on, and copied — the way to start a pack of your
own is to **copy the demo**:

```bash
npx tsx engine/cli.ts pack new <name>      # packs/<name>: the demo pack under names derived from <name>
```

([Build your first module](#build-your-first-module) goes through it.) A pack
that exists somewhere else is brought in by [installing it](#installing-a-pack):

```bash
npx tsx engine/cli.ts pack add <git URL | local folder>
npm start
```

- **Nothing to register.** `packs/index.ts` is written from the directories
  under `packs/` by `npm install`, `npm start`, `npm run typecheck`, the
  client build and the tests (`scripts/gen-pack-registry.ts`; by hand:
  `npm run packs:registry`) — and by the engine itself when a command is run
  in a checkout that does not have the file yet. It is never committed.
- **What git tracks.** Of `packs/` this repository tracks the README and the
  demo pack; every other `packs/<name>/` is ignored (`.gitignore`), so a
  pack you install, clone or create there leaves the checkout clean
  (`git status` shows nothing) and can be a repository of its own. To track
  a further pack in this repository instead, add one line for it to
  `.gitignore`: `!/packs/<name>/`. That list is also what "shipped with the
  swarm" means in the pack list.
- **A real directory, not a symbolic link.** A pack's code imports the core
  by relative path (`../../engine/…`), which resolves from where the files
  really are. A linked pack is reported and left out of the registry, but the
  client build still finds it and fails: remove the link.
- **Removing one**: take it out of `packs` in the config,
  `npx tsx engine/cli.ts pack remove <name>`, start again.

## Installing a pack

> **A pack is code that runs inside the swarm server with your credentials.**
> Once enabled, its server code can do whatever that process can: read the
> config and the secrets, call the connected tools, start agents, read and
> write the checkouts. Install a pack only from a source you trust — the
> swarm cannot check that for you. There is no catalogue of packs, and
> nothing is fetched or updated by itself: a pack only ever comes from a
> source you type.

**From the command line** (the checkout is the working directory):

```bash
npx tsx engine/cli.ts pack list
npx tsx engine/cli.ts pack new <name> [--no-typecheck]
npx tsx engine/cli.ts pack add <git URL | local folder> [--name <name>] [--no-typecheck]
npx tsx engine/cli.ts pack remove <name> [--force]
```

`pack list` prints every pack found under `packs/`, one line each — whether
the config enables it, where it came from, its modules and its agents:

```
hello-world  [available, not enabled — shipped with the swarm]  modules: greeting; agents: greeter, greeting-reviewer
```

`pack new` is described under [Make it yours](#3-make-it-yours).

`pack add`

1. fetches the source into a temporary directory: a **folder** is copied
   (without its `.git` and `node_modules`); a **git URL** (`https://`,
   `ssh://`, `git@host:path`, `file://`) or the path of a bare repository is
   cloned with `git clone --depth 1`, and the clone keeps its `.git` — you
   update it later with git, in `packs/<name>`. Git never asks for a
   password here: use a URL your git can already reach;
2. checks it: it has a `pack.ts` at its top; its name — the one `pack.ts`
   declares, which is also the directory it is installed under — is lower
   case letters, digits and dashes; no pack of that name is installed; it
   contains no symbolic link (the result is a real directory inside `packs/`,
   never a link). `--name` may repeat the pack's name; a pack cannot be
   installed under another one, because its code and its declaration go by
   it;
3. puts it at `packs/<name>` and rewrites the registry (`packs/index.ts`);
4. compiles the pack against the core — the engine, server, client and test
   projects, whichever the pack has code for — and prints the compiler's
   lines about the pack's files. A pack that does not compile is still in
   place (the command exits 1 and says how to remove it): the swarm will not
   build or start with it until it is fixed or removed;
5. prints what it brings — modules, agents, commands, connector presets,
   prompt fragments — and what to do next.

Nothing of the pack is run by the preview or the checks: its declaration is
read as text, and compiling runs no code. Once installed, though, the pack's
declaration file (`pack.ts`) is loaded by every swarm process — the engine
commands and the server — even while the pack is not enabled: **install only
code you trust**, and read an unknown pack in a folder outside `packs/`
first. **Nothing is enabled by `pack add`**: enable the
pack (**Settings → Modules → Packs**, or `"packs": ["<name>"]`), switch on
the modules you want, and restart. Pack code is loaded when the server
starts, and a built client has to be built again for the pack's screens —
`npm start` does both.

A swarm that is running while you install or remove a pack — with the
command or from Settings — goes on running as it was: nothing of `packs/` is
loaded into it, or dropped from it, before you restart it. The server under
`npm start` is restarted by itself when a file of the core changes; `packs/`
is left out of what it watches (the `dev` script of `ui/server`), so an
install is answered and logged like any other request, and a change to a
pack's server code — your own pack's, while you write it — also takes a
restart.

`pack remove <name>` deletes `packs/<name>` and rewrites the registry. It
refuses while the config lists the pack in `packs`, unless `--force`. (The
demo pack can be removed like any other, but there is no need to: a pack that
is not enabled does nothing, and since this repository tracks it, git shows
its files as deleted — `git checkout -- packs/hello-world` brings it back.) The
settings the pack's modules had stay in the config, and are reported as
"module <id> is configured but its pack is not installed — install it or
remove the block" until you remove them or install the pack again.
`npx tsx engine/pack-cli.ts remove <name>` is the same command without the
rest of the engine, for a pack so broken that the engine CLI does not load.

**From the control panel**: **Settings → Modules → Install pack**. Type the
git URL or the folder and choose **Look At This Pack…**: the source is
fetched into a temporary directory (the system's, or the one
`SWARM_PACK_STAGING_DIR` names; a copy that was looked at and never installed
is removed when it is cancelled, after 15 minutes, or by the next start of the
server) and the page shows what it brings and anything that is in the way. **Install** installs exactly the copy you looked
at (not a second fetch), checks it against the core, and tells you to restart
— and, in a built deployment, to build the client again. **Remove** deletes
an installed pack, with the same guard as the command line: disable it under
Packs and save first. The routes behind it (`/api/packs…`) need the server
token and are refused from another origin like every route that changes
something, and each preview, install and removal is written to the audit log
(`.swarm/audit.log`) with the pack's name and its source, without the user
or password of a URL.

**By hand** it is still a clone or a copy: `git clone <repository>
packs/<name>` or `cp -R <folder> packs/<name>`, then `npm start`. The folder
is found by itself: after the next start it is listed under Settings →
Modules → Packs, available and not enabled.

## Build your first module

The repository ships one pack, the demo pack `packs/hello-world`: one
module, **Greeting**, with one of everything. It is in the packs folder of
every clone, found like any other pack, and enabled nowhere. Switch it on,
look at it work, then copy it into a pack of your own.

### 1. Enable it

```bash
npx tsx engine/cli.ts pack list
npm start
```

There is nothing to install: `pack list` already shows `hello-world`,
*available, not enabled — shipped with the swarm*, with what it brings: the
module `greeting`, the agents `greeter` and `greeting-reviewer`.

Open the control panel, **Settings → Modules**: enable the pack
`hello-world`, switch **Greeting** on, and restart (`Ctrl-C`, `npm start`) —
modules are decided when the server starts. A **Greeting** tab is now in the
navigation. The same in `.swarm/config.json`:

```json
{
  "version": 6,
  "packs": ["hello-world"],
  "modules": { "greeting": { "enabled": true } },
  "greeting": { "name": "Ada", "shout": false }
}
```

### 2. Read it, file by file

| File | What it shows |
|---|---|
| `pack.ts` | The declaration. One module with the id `greeting` (the config switch `modules.greeting.enabled`), a **config block** at `greeting` with its schema (`name`, `shout`), the agent it brings, its CLI, its server entry, its tab, and what its runs are called and capped at. Data only: it imports nothing but types. |
| `pack.json` | The pack's description, shown in Settings. A real pack also lists here what it adds to core agents. `"template": true` marks the demo as the pack `pack new` copies; a copy does not have it. |
| `agents/greeter.md` | **The agent**: frontmatter (`id`, `tier`, `job`, `abilities`) and a prompt that uses placeholders (`{{swarmName}}`, `{{swarmRoot}}`) and writes its result through the pack's CLI. It is rendered for the harness only while the module is on. |
| `agents/greeting-reviewer.md` | **An agent for a lifecycle stage.** No `job`: it works whatever stage the workflow gives it, and its prompt takes that stage, where it hands on to and where it sends work back from placeholders (`{{workflowRole}}`, `{{nextStage}}`, `{{backStage}}`). Not rendered until the config has a stage for it — see [A stage of the lifecycle](#a-stage-of-the-lifecycle). |
| `engine/greeting.ts` | The module's logic as pure functions — what the test, the CLI and the route all call. |
| `engine/greeting-store.ts` | Where the module reads its settings (its block of the config) and keeps its state (one file under the data directory, `.swarm/greeting/`). |
| `engine/greeting-cli.ts` | The CLI the agent calls (`show`, `note "<text>"`). Agents change state through a CLI, never by editing files. |
| `server/greeting.ts` | **The server route**: exports `serverModule`, whose `register(app, ctx)` adds `GET /api/greeting` and `POST /api/greeting/ask`. The second starts the agent with `ctx.spawnJob`, so the run goes through the launch policy, the capability gate and the run registry like any other. |
| `client/index.tsx` | Maps the module id and tab id of `pack.ts` to a lazily loaded component. |
| `client/GreetingTab.tsx`, `client/greeting.css` | **The tab**: fetches the route, shows the greeting, has a button that asks the agent for a line. Its styles are its own file, with its own class prefix. |
| `tests/greeting.test.ts` | **The test**: a plain script — the logic, the declaration, the config block, the CLI. `npm test` runs it (`npm run test:packs` runs the tests of every pack in the folder). |

Try the pieces from a shell (the data directory is `.swarm/` unless
`SWARM_DATA_DIR` names another):

```bash
npx tsx packs/hello-world/engine/greeting-cli.ts show      # the greeting, from the config block
npx tsx packs/hello-world/tests/greeting.test.ts            # the pack's test
npx tsx engine/cli.ts render                                # renders the agents; reports problems
curl -H "Authorization: Bearer $(cat .swarm/server-token)" http://127.0.0.1:7717/api/greeting
```

### 3. Make it yours

**Copy the demo.** A pack you write lives in `packs/` from the start, and it
starts as a copy of the demo pack under names of its own:

```bash
npx tsx engine/cli.ts pack new acme-reports
```

1. `pack new <name>` copies `packs/hello-world` to `packs/<name>` and renames,
   in every file and every file name, what has to be unique among everything
   installed — all derived from `<name>` (lower-case words joined by dashes,
   starting with a letter):

   | | In the demo | In `pack new acme-reports` | How it is derived |
   |---|---|---|---|
   | The pack: its directory, `name:` in `pack.ts`, the `packs/<name>/…` paths (`clis`, `server`, the CLI path in the agent's prompt) | `hello-world` | `acme-reports` | the name |
   | The module: its `id` — and with it the switch `modules.<id>.enabled`, the config block (`config.path`), the tab id in `pack.ts` and `client/index.tsx`, the `id` of `serverModule`, the directory of its state | `greeting` | `acmeReports` | the name in camelCase |
   | The module's title and the tab's label | `Greeting` | `Acme Reports` | the name as words |
   | Files, routes, CSS classes | `engine/greeting-cli.ts`, `/api/greeting`, `.hw-greeting` | `engine/acme-reports-cli.ts`, `/api/acme-reports`, `.hw-acme-reports` | the name as it is |
   | Types, functions, constants | `GreetingConfig`, `composeGreeting`, `GREETING_DEFAULTS` | `AcmeReportsConfig`, `composeAcmeReports`, `ACME_REPORTS_DEFAULTS` | PascalCase, UPPER_SNAKE_CASE |
   | The agents (files, `id:`, the module's `agents`, the run names) | `greeter`, `greeting-reviewer` | `acme-reports-greeter`, `acme-reports-reviewer` | the name in front; an agent named after the module follows the module |

   It then rewrites the registry, compiles the copy against the core (engine,
   server, client, tests) and prints the renames and the next steps. The copy
   gets a `pack.json` and a README of its own, and is not a template.
   Nothing is enabled, and the demo pack is not touched.
2. It refuses a name that is not one, a name that exists under `packs/`, and
   a name whose module id, config block or agents are taken already (by the
   core or by another pack here — a module id is unique among everything
   installed). A name under which the copy does not compile — a word of the
   demo's own code, such as `note` — is refused too, and the copy is removed
   again.
3. The copy is found by itself like any pack: enable it under **Settings →
   Modules** (it can run beside the demo — they share nothing), restart.
4. Replace the logic, the agents' prompts and the tab with your own — the
   copy still does what the demo does. Add fields to the config schema as you
   need them; a value the schema does not allow is reported by
   `npm run engine -- config-check` and in Settings.
5. `npx tsx packs/<name>/tests/<name>.test.ts`, then `npm test`. This
   checkout's git ignores `packs/<name>/`: make it a repository of its own
   (`git init packs/<name>`), or track it here by adding the line
   `!/packs/<name>/` to `.gitignore`.

By hand it is the same steps: `cp -R packs/hello-world packs/acme`, set
`name: "acme"` in `pack.ts` (it must be the directory's name), change the
paths that start with `packs/hello-world/`, rename the module (`id`, `config`
path, route addresses, tab id, the `id` of `serverModule`) and the agents,
and take `"template": true` out of `pack.json`.

The rest of this page is the reference for each part.

## Layout

```
packs/<name>/                 name: lower case, digits and dashes
  pack.json                   description; additions to core agents
  pack.ts                     modules and environment providers (declarations only)
  agents/<id>.md              agents of the pack
  commands/<name>.md          commands of the pack
  fragments/<agent id>/<section>.md
                              text for a core agent's prompt
  connector-presets/<id>.json connector presets
  engine/  server/  client/   code of the pack's modules
  tests/*.test.ts             run by `npm run test:packs`
  profile.json                optional: an example `.swarm/config.json`
```

Only `pack.ts` is required for a pack that brings modules; a pack with prompt
knowledge only needs `pack.json` and the `pack.ts` stub below.

## pack.json — additions to core agents

```json
{
  "description": "Acme: rollout rules, build notes and the preview environments.",
  "agents": {
    "metrics-analyst": { "capabilities": { "optional": ["acme.warehouse.read"] } },
    "pr-reviewer":     { "abilities": ["subagents"] }
  }
}
```

A capability a pack adds must start with the pack's name (`acme.…`); a
connector then maps it to a tool like any core capability. Abilities come from
the fixed list in `engine/agents.ts` (`shell`, `read`, `search`, `edit`,
`write`, `worktree`, `subagents`).

## Agents and commands

Same format as the core ones in `agents/` and `commands/`: frontmatter, then
the prompt.

```markdown
---
id: warehouse-scout
description: One line: what it does and what it never does.
tier: standard                 # fast | standard | reasoning — never a model name
job: warehouse.scan            # leave `job` out for an agent that works a lifecycle stage (below)
abilities: shell, read
capabilities:
  required: acme.warehouse.read
  optional: tracker.issue.get
onMissing: block               # block | skip-stage | degrade
---

You are the warehouse scout for **{{swarmName}}**. …
```

Rules the renderer and the lint enforce (`npx tsx engine/cli.ts render`
reports problems; `tests/agents-lint.test.ts` fails on them):

- Name **capabilities**, never tool ids. The rendered prompt ends with a
  *Tools in this environment* section listing the exact tools of the enabled
  connectors and their usage notes.
- Use **placeholders** for anything that depends on the installation:
  `{{swarmRoot}}`, `{{tracker}}`, `{{codeHost}}`, `{{org}}`, `{{projects}}`,
  `{{status:<stage>}}`, `{{tool:<capability>}}`, … (the full list is
  `PLACEHOLDERS` and `PLACEHOLDER_KINDS` in `engine/agents.ts`).
- Name **no stage of the lifecycle**: the installation configures it. Use
  `{{stage}}`, `{{nextStage}}`, `{{backStage}}`, `{{questionStage}}`,
  `{{workflowRole}}` (the lint refuses a built-in stage id in a core agent; a
  pack agent that names one would break on a workflow without it).
- No wording that ties the prompt to one harness (a harness's own tool names,
  paths of rendered files). This holds for pack agents too.
- State is changed only through the engine CLI (`npx tsx engine/cli.ts …`, or
  the pack's own CLI).

A pack agent may name the company's products and rules freely: that is what
the pack is for.

## A stage of the lifecycle

The lifecycle is a list of stages in the installation's config
(`workflow.stages`, Settings → Workflow; `docs/ARCHITECTURE.md`, "Lifecycle").
A pack cannot change it — it is the installation's — but it can bring what a
stage needs: **the agent**. Adding a stage of your own then takes two things.

**1. The agent file**, `packs/<name>/agents/<id>.md`, without `job` (an agent
with a `job` is started by a module; one without is a stage agent):

```markdown
---
id: security-auditor
description: Looks at an implemented change for security problems before a pull request is opened.
tier: reasoning
abilities: shell, read, search
onMissing: block
---

You are the security-auditor for **{{swarmName}}**. You are given one feature `key`.

## Your place in the workflow
{{workflowRole}}

## Steps
1. `npx tsx engine/cli.ts feature <KEY>` — read the analysis and the `work` entries.
2. Review each diff.
3. Clean: `npx tsx engine/cli.ts set-stage <KEY> {{nextStage}} --by security-auditor`
4. A finding: log it, then `npx tsx engine/cli.ts set-stage <KEY> {{backStage}} --by security-auditor --note "<finding>"`
```

If the agent belongs to a module, list it in the module's `agents` (it is
then there only while the module is on); a pack agent outside any module is
there whenever the pack is enabled.

**2. The stage entry** in the installation's config (or the same in the
editor: *Add After* on the stage before it, then pick the agent):

```json
{ "id": "security_review", "label": "Security review", "kind": "agent",
  "agent": "security-auditor", "next": "review", "back": "implementing", "retries": 2 }
```

with `"next": "security_review"` on the stage that should lead to it. The id
is free-form (`a-z`, digits, `_`). Nothing else is needed: the board gets the
column, the tick starts the agent, the engine checks its moves against the
definition (it may hand on to `next`, send back to `back`, raise a question,
block or fail — and only for features in its own stage), the hand-off
timeline and the tracker status (`"status": "…"` on the stage) follow.

What the engine does for you, and what the prompt therefore must not do:

- A gate or a sign-off after your stage is opened by the engine when the
  feature enters it. The agent only hands on.
- `retries` is counted by the engine: past the limit a send-back blocks the
  feature for the person.
- A stage whose agent tests — records cases with evidence through
  `test-start` / `test-case` / `test-finish` and lets the verdict move the
  feature — says so in its entry: `"testRounds": true`. Without it those
  commands are refused in the stage (only a stage the core testing agent
  works runs test rounds unasked).
- An agent without a stage in the workflow is not rendered and cannot be
  started; `npx tsx engine/cli.ts workflow --check` says when a stage names
  an agent that has no definition (the pack is not enabled, or its module is
  off).

A pack may ship a suggested lifecycle in its `profile.json` (an example
config: `workflow.stages` with its stages in place); importing it is the
installation's choice. The demo pack has the smallest case:
`agents/greeting-reviewer.md` and, in its README, the stage entry for it.
`tests/agents-lint.test.ts` renders it on a workflow with that stage, and
`tests/e2e.test.ts` runs a whole issue through a lifecycle with a stage and
an agent the core does not know.

## Fragments — text for a core agent

A core agent's body may declare sections:

```markdown
{{#section e2e-environment}}
Default text, used when no enabled pack has a fragment for this section.
{{/section}}
```

`packs/<name>/fragments/<agent id>/e2e-environment.md` replaces that default.
A fragment is part of a core agent's prompt, so the rule above holds for it
too: no stage name — a core agent is rendered for whatever stage the workflow
gives it (or not at all, when the workflow has no stage for it).
A fragment whose name matches no declared section is appended to the end of
the prompt. Fragments of several enabled packs are joined in pack order.
Fragments may use placeholders.

## Connector presets

`connector-presets/<id>.json` has the same shape as the core presets in
`engine/connector-presets/` and is validated the same way
(`validateConnectorPreset`): the MCP entry with credentials as
`${secret:NAME}`, the capability map, usage notes per capability, the
documentation it was written from, and a provenance marker for every tool
name. It appears under **Settings → Connectors → Add** while the pack is
enabled.

## Modules

`pack.ts` exports a `PackDefinition` (`engine/modules.ts`). It is loaded with
the config, so it holds declarations only and imports nothing but types:

```ts
import type { PackDefinition } from "../../engine/modules.js";

const pack: PackDefinition = {
  name: "acme",
  modules: [
    {
      id: "warehouse",                       // config: modules.warehouse.enabled
      title: "Warehouse checks",
      description: "Nightly checks of the warehouse loads.",
      config: { path: "warehouse", schema: { t: "object", fields: { checkAt: { t: "array", of: { t: "string" } } } } },
      agents: ["warehouse-scout"],           // rendered only while the module is on
      commands: ["swarm-warehouse"],
      clis: { warehouse: "packs/acme/engine/warehouse-cli.ts" },
      server: "packs/acme/server/warehouse.ts",
      tabs: [{ id: "warehouse", label: "Warehouse", hint: "Last night's loads", group: "insights", icon: ["M2 4h12v8H2z"] }],
      passes: { warehouse: { path: "/api/warehouse/pass", what: "warehouse pass" } },
      runs: { actions: { "warehouse-scout": "Scan Warehouse" }, budgetsUsd: { "warehouse-scout": 4 } },
    },
  ],
  environmentProviders: [],
};
export default pack;
```

A pack without modules exports `{ name: "acme", modules: [] }`.

- **Config.** The module's block lives at `config.path` and is validated by
  the schema fragment given there. Everything else about the module is off
  unless `modules.<id>.enabled` is true *and* the pack is in `packs`.
- **Server.** The file named by `server` exports `serverModule`
  (`ui/server/modules.ts`): `register(app, ctx)` adds the routes, `startJobs`
  arms timers, `scheduleInputs(cfg)` names the config values a timer depends
  on. The server loads it only when the module is on at boot; a module that
  is off has no routes and none of its code is loaded. Use `ctx.spawnJob` to
  start agent runs: they then go through the same launch policy, capability
  gate, push guard and run registry as every other run.
- **Client.** `client/index.tsx` default-exports a `ClientPack`
  (`ui/client/src/moduleApi.ts`): per module id, the components of its tabs
  and of the sections it adds to another module's tab, each lazily imported.
  The client build finds the file by a glob (`npm start` builds what
  changed). Keep the pack's styles in the pack's own CSS files.
  A tab's `group` says where it sits: `work` makes it a view of Work
  (`/work/<tab id>`), `insights` a view of Insights, any other an entry of
  the Modules group (`/modules/<tab id>`). A tab that works with the work
  items reads them with `useWorkItems()` (`ui/client/src/workItems.tsx`).
  A module may also export `workItemActions`: a component given a work item
  (`WorkItemActionsProps`) that renders buttons among the actions of the
  item's drawer, or nothing for an item that is not its own.
- **Building on a core module.** The core modules `teamPool`,
  `myPullRequests` and `reviewRequests` (`engine/modules.ts`) are optional
  like a pack's own. A pack module that builds on one — its server entry
  imports from `ui/server/reviews.ts`, its client from
  `ui/client/src/modules/reviewRequests/` — imports that code itself, so it
  works whether or not the core module is switched on. A fragment for an
  agent of a core module (`fragments/pr-doctor/…`) is placed while that
  agent is rendered, that is while its module is on.
- **A separate process.** A module may declare `process`: an entry file,
  and optionally a file that must exist (`requires`) or a file that says
  whether the process can be started (`ready`, exporting
  `processReadiness(ctx)` → `{ ready, reason? }`). `scripts/start.sh` starts
  it while the module is on and it is ready, and prints the reason
  otherwise; it follows the list while it runs, so a process starts once it
  becomes ready.
- **Automation.** What starts a pack's agents and jobs, and what may be
  decided after them without a person, is declared — nothing of a pack runs
  on a timer or after another run except through a rule the person can see,
  edit and pause in Settings → Workflow (docs/ARCHITECTURE.md, *Automation*).
  - An **agent** says it in its frontmatter; `agents-lint` refuses one
    without:

    ```yaml
    triggers:
      supports: manual, schedule, after, webhook   # manual | stage | schedule | after | event | webhook | slack
      default: schedule 1d                         # manual | stage | schedule <every> | after <id> | event <name>
      item: none                                   # what one run is about: work-item | pull-request | review-request | none
      also: after warehouse-pass                   # further default triggers, ";"-separated: each a rule of its own (<id>:after-warehouse-pass)
      decisions: warehouse.reload                  # the decision points that follow it
      outward: false                               # true = it acts outside the swarm (posts, writes, pushes)
      why: Read-only; a reload is the decision warehouse.reload.
    ```

    An agent that works a stage of the lifecycle declares `supports: stage,
    manual` and `default: stage`. An automatic default (`schedule`,
    `after`, `event`) of an agent or job that only reads is in effect once
    the module is switched on; write `default: schedule 1d off` to offer the
    rule filled in but switched off — the right choice for anything that was
    not asked for by switching the module on. **A pack's agent or job that
    acts outside the swarm never starts by its declaration**: one that is
    declared `outward`, and any agent that asks for a capability that writes
    (a `write` capability of `engine/connectors.ts`), gets its default rule —
    and its `also` rules — switched off. The person switches it on in
    Settings → Workflow, where they are told what it will do and confirm it.
  - A **job that is not an agent**, and each **decision point**, is declared
    in the module's definition:

    ```ts
    jobs: [{ id: "warehouse-pass", title: "Warehouse pass", supports: ["manual", "schedule", "webhook"], default: "schedule 1d off" }],
    decisions: [{
      id: "warehouse.reload", title: "Reload a failed table",
      what: "Whether a table whose load failed is loaded again.",
      after: ["warehouse-scout"],        // whose result it decides on
      performs: "warehouse-pass",        // what it starts when it acts
      item: "none", outward: true, reversible: false, irreversibleNote: "A reload cannot be taken back.",
      fields: ["labels", "minMinutesBetween", "params"],   // the policy fields it reads
      consequence: "A table whose load failed is reloaded in the warehouse without anyone confirming it.",
    }],
    ```

    `outward: true` means it acts outside the swarm: the rule must then be
    confirmed when saved, and `consequence` is the sentence shown. The
    confirmation is kept on the person's machine, for the rule as they
    confirmed it; a profile cannot carry it. A decision point of a pack
    cannot declare itself on (`defaultEnabled` is not part of the
    declaration; one that sets it is reported by the lint and ignored).
    A job may declare `also: ["after <id>"]` like an agent.
  - The module's **server** file says how: in `register` or `startJobs`,
    `ctx.automation.registerStarter("<id>", { start, lastRunAt?, items?, runNames? })`
    for each startable — `start` begins a run (through `ctx.spawnJob`) and
    answers `{ started, runId?, reason? }`; `items` lists what the last run
    reported, so an `after … items: "new"` rule can run once for each — and
    `ctx.automation.registerDecision("<id>", { candidates, evaluate, perform, undo? })`
    for each decision point: what waits, the policy on one item as
    conditions with their values, carrying it out, and taking it back when
    the point is declared reversible. A decision point is off until the
    person gives it a rule — the catalog enforces it. `evaluate` must fail a
    condition whose fact it does not have, and the runtime calls `perform`
    for one item of a point at a time, once per version of the item
    (`facts.version`). With "ask first" on the rule, `perform` is called
    only after the person said yes in the Inbox. Raise events with `ctx.automation.emit`, and
    tell the runtime a job ended with `ctx.automation.finished("<id>")` when
    it is not a run of the registry (those are reported by themselves). Do
    not arm a timer of your own for something a rule can start.
  - A **review section of your own** (`registerReviewVariant` /
    `startReviewVariantJobs` of `ui/server/reviews.ts`) registers its sync and
    its reviewer with the runtime by itself, under the ids of its
    `syncJob` and `reviewerAgent`: declare those two agents' triggers and the
    sync runs by its rule (a section whose sync is not declared keeps the
    cadence of its `syncIntervalMs`). A rule that starts the reviewer for one
    request (`after <sync>` with `items`, an event, a webhook) reviews that
    request once per commit. A rule that names none — the reviewer declared
    `default: after <sync>` — asks the section which requests are due:
    `autoReviews(api)` of the variant returns their ids (how many at once,
    how soon again after new commits, how old at most are the section's own
    settings).
  - In the editor the module's nodes appear in the **Automations** lane
    under the module's title while the module is on, with the arrows its
    `after` and `performs` give.
- **Runs for an item of the module.** A run started with `ctx.spawnJob` may
  name what it is for: `target: { type, key }`. Besides the core's kinds
  (`feature`, `pr`, `pool`, `global`) the type may be a kind of item of your
  own; list it in `opens` of the tab that shows such items, and the run's
  target chip opens that tab with the item's key.
- **A config migration.** `migrateConfig(layer, from, { profile })` in
  `pack.ts` is the pack's part of the migration of a config file written in
  an earlier version: it is called once for each version step the file goes
  through, after the core's own step (`layer` is then in the shape of version
  `from + 1`), and returns the layer to go on with — or nothing. Use it to
  write out a value a module of yours needs so that an old install behaves as
  before. It must be pure. Only an installed pack is asked — and a pack that
  is installed after the file was migrated is asked then: the migrated file
  records the version it came from and the packs that were there
  (`"migrated": { "from": 4, "packs": [] }`), and on the first load with a
  pack that is not in that list the core calls its `migrateConfig` for every
  step from that version on, with the file as it is now, and adds the pack to
  the list (the file is backed up first, as for any migration). So a cadence
  or a switch the file had for your module — `"0"` for "no timer", say — still
  becomes the rule it should be, instead of the job running on its declared
  default. Two things follow for the function: read your settings only from
  your own blocks, which the core keeps as they are while it does not know
  them, and leave alone what is already there (a rule the file has, a value
  that is set), because the file may have been edited since.
- **Environment providers.** `environmentProviders` names a provider of
  ephemeral test environments and the capability its connector provides
  (`testing.ephemeralEnv.provider` selects one). How to drive it is prompt
  knowledge: a fragment for `testing-agent` / `release-tester`.

## Tests

Put them in `packs/<name>/tests/*.test.ts` (plain `tsx` scripts that exit
non-zero on failure). `npm test` runs the core tests and then every pack's.
Useful ones: a render of every agent with the pack's profile (no unresolved
placeholder, no problem reported), and the pure logic of each module.

Two core tests concern every pack:

- `tests/neutral-lint.test.ts` fails when core code names something an
  installed pack brings (its name, a module id, a route, a file, a CSS
  class), and when any committed file — tests and docs included — names a
  company, a team or a person. The core reaches a pack through the registry
  only; a test that exercises a pack belongs in the pack's own `tests/`.
- `tests/no-pack-build.test.ts` runs the core on a copy of the tree with the
  packs folder emptied, and `tests/e2e.test.ts` on a clone with no pack
  enabled. A pack — the demo pack included — must not be needed for the core
  to typecheck, build, start or complete a feature.

The core's own tests of the pack mechanism use the demo pack, where it is:
`tests/example-pack.test.ts` takes a clone of the tree as it is — the demo
pack found in its packs folder, not enabled — and runs the typecheck, the
client build, the pack parts of `tests/modules.test.ts`,
`tests/config.test.ts`, `tests/agents-lint.test.ts` (which enable it) and the
pack's own test there. `tests/pack-new.test.ts` covers `pack new` (the copy
compiles, its tests pass, its names are consistent, bad and existing names
are refused) and what git tracks and ignores under `packs/`.

## Checklist

1. `packs/<name>/` — a real directory — with `pack.ts` (and `pack.json`);
   `npx tsx engine/cli.ts pack list` shows it.
2. `npx tsx engine/cli.ts render` reports no problems with the pack enabled.
3. `npm test` passes, with the pack and (by the tests above) without it.
4. Nothing of the pack is named outside `packs/<name>/`, and `git status` of
   the checkout is clean (or shows the one `!/packs/<name>/` line you added to
   track it here).
