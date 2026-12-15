# Swarm — architecture

A development agent swarm that takes the tracker issues assigned to you
through the full feature lifecycle, with a human
gate after analysis and an interactive UI to monitor and steer the work.

The core is generic: the product name (`app.name`), the tracker, the code host,
the projects, the harness, the connectors and the optional modules come from
the config. Company-specific agents, prompt knowledge, connector presets and
modules live in packs (`packs/<name>/`, see [PACKS.md](PACKS.md)); a pack
documents its own modules next to its code. This document describes the core
as it is built; where it and the code disagree, the code is right.

## Where things are

| Path | What |
|---|---|
| `engine/` | The deterministic core: config and its schema (`config.ts`), feature state (`state.ts`), the lifecycle as data — stage kinds, templates, validation, which moves a definition allows (`lifecycle.ts`) — and the decision who works a feature next (`workflow.ts`), agent definitions and rendering (`agents.ts`, `render.ts`), connectors and capabilities (`connectors.ts`, `connector-presets/`), tracker and code-host vocabulary (`tracker.ts`, `codehost.ts`), testing rounds (`testing.ts`), settings sections (`settings.ts`), optional modules (`modules.ts`), and the CLIs agents call (`cli.ts`, `prs-cli.ts`, `reviews-cli.ts`). Node built-ins only; no network call. |
| `engine/migrations/` | Everything that knows an earlier config or state version. |
| `agents/`, `commands/` | The canonical, harness-neutral agent and command definitions. |
| `ui/server/` | The Fastify server: API, SSE, the tick (`dispatch.ts`), the run registry (`runs.ts`), harness adapters (`harness/`), connectors and the MCP test client, settings, audit, recovery, background jobs. |
| `ui/client/` | The Vite + React control panel. |
| `scripts/` | `start.sh`, `install.sh`, `autostart.ts`, `tick.ts`, the push guard, the pack registry generator and the pack test runner. |
| `slack/` | The optional Slack bot (a module with its own process). |
| `packs/` | The packs of this checkout, one folder each; every folder with a `pack.ts` is found by itself. Git tracks its README and the demo pack (`packs/hello-world`) and ignores every other folder; `packs/index.ts` is the generated registry. |
| `tests/` | Plain `tsx` tests, run by `npm test`. |

Two directories matter at run time. The **application directory** is the
checkout: code, canonical definitions, and the rendered harness files
(`.claude/agents`, `.claude/commands` — build artefacts, git-ignored). The
**data directory** holds `.swarm/` (config, state, logs, secrets, the API
token); it is `SWARM_DATA_DIR`, by default the checkout itself. Agent runs are
started with the application directory as their working directory and the data
directory in their environment, so `npx tsx engine/cli.ts …` reads and writes
the right store from any run.

## Optional modules (`engine/modules.ts`)

A module is a feature switched on in the config (`modules.<id>.enabled`). It
declares, as data: id, title, its config block (a dotted path plus the schema
fragment that validates it), the agents and commands that belong to it, its
engine CLIs, its server entry (a file that exports `serverModule`: routes,
scheduled jobs, the config values its timers depend on), its client tabs and
the sections it adds to another module's tab, the passes `npm run tick` can
start, what its runs are called, capped at and may reach (`runs`), the
schedules that are its own (`schedules`: listed in Settings only while it is
on), and prompt text it adds to a core agent while it is on (`fragments`: a
directory of `<agent id>/<section>.md`, placed like a pack's fragments).

- **Core modules** (`CORE_MODULES` in `engine/modules.ts`), all off on a
  fresh install:

  | id | title | what it is | server entry | client |
  | --- | --- | --- | --- | --- |
  | `teamPool` | Team backlog | the team's unassigned issues as candidates to claim; add by key; the read-only `pool-pr-check` | `ui/server/pool.ts` | `src/modules/teamPool/` (a view of Work) |
  | `myPullRequests` | My pull requests | the person's open pull requests, `my-prs-sync` / `my-prs-status`, `pr-doctor` actions, auto update-branch, alerts | `ui/server/prs.ts` | `src/modules/myPullRequests/` |
  | `reviewRequests` | Review requests | review requests, `pr-reviewer` drafts, `review-poster`, `pr-explainer` | `ui/server/reviews.ts` | `src/modules/reviewRequests/` |
  | `slack` | Slack bot | a separate process (`slack/index.ts`); its settings — the `slack` config block, two tokens in the secret store — are core routes (`ui/server/slack.ts`, `/api/slack`) and a core Settings section, so the setup wizard can offer them while the module is off | — | Settings → Slack |

  The first three were part of every installation up to config version 2.
  A module also declares what else is its own, and the core holds it back
  while the module is off: `intents` (the team backlog's `claim` and
  `dismiss`, applied by `engine/team-pool.ts` — imported by `engine/cli.ts`
  only while the module is on — and refused otherwise, by `POST /api/intents`
  and by `apply-intents`), `schedules` and `config.path` (left out of the
  Settings sections and of `GET /api/schedules`; `engine/settings.ts`
  `hiddenPaths`). The stage `candidate` stays in the record's shape so that
  records written while the module was on keep loading; with the module off
  nothing creates one. For Settings and the schedules list "on" is what the
  running process loaded at boot, not the switch in the file: a module
  switched on and waiting for a restart has no routes, no timers and no rows.
  The lifecycle needs none of them: `pr-manager`, `pr-sync`,
  `pr-conflict-monitor`, `tracker-discovery` and `tracker-sync` are lifecycle
  agents and belong to no module. What a module needs from the server it
  gets through `ModuleContext` (`ui/server/modules.ts`) — launching a run,
  single-flight job names, running a discovery (`runDiscovery`), the
  automation runtime (what follows a run is a rule, not a hook) — so the
  server's entry point
  (`ui/server/index.ts`) names no module. While a module is off its server
  file is not imported, its routes are not registered (404), its timers are
  not armed, its agents and commands are held back from rendering and from
  launching, its schedules and options are left out of Settings, its
  fragments are not placed, and the client does not load its chunk.
- **Pack modules**: a pack's `pack.ts` exports them. The installed packs are
  listed in one generated file, `packs/index.ts`
  (`scripts/gen-pack-registry.ts`). It is never committed: `npm install`,
  `npm start`, the typecheck, the client build and the tests each write it
  from the directories under `packs/` (and the engine does when the file is
  not there yet), so adding or removing a pack needs no step of its own. It is the only file through which the core imports from
  `packs/`. A clone has one pack there, the demo pack (`packs/hello-world`),
  found like any other and enabled nowhere: a fresh install starts with no
  pack in config `packs` and no module on. The core does not depend on it:
  with the packs folder emptied the registry is an empty list and the core
  typechecks, builds and passes its tests on its own
  (`tests/no-pack-build.test.ts`). `tests/example-pack.test.ts` takes a clone
  as it is — the demo pack found, not enabled — and runs the pack parts of
  the tests there; `tests/pack-new.test.ts` holds what git tracks and ignores
  under `packs/` and starts a pack from a copy of the demo
  (`npx tsx engine/cli.ts pack new <name>`, `engine/pack-new.ts`).
- **On** means: the flag is set, the module is installed, and (for a pack's
  module) the pack is in config `packs`. Decided at server start.
- **Off** means: no routes (their addresses answer 404), no jobs, no agents
  or commands rendered (`loadSources` / `findAgent` leave them out), no tabs,
  and none of the module's server or client code is loaded.
- **Server** (`ui/server/modules.ts`): loads the server entry of each enabled
  module by path — never a static import — and calls `register` and
  `startJobs`. `GET /api/modules` lists every installed module, whether this
  process runs it, the routes it registered, and the packs' test-environment
  providers. Routes and timers are fixed at boot; a module switched off in
  the config while the server runs keeps them until the restart, but its
  agents are no longer started (`launchRefusal` in `ui/server/runs.ts`
  refuses an agent whose module is off, on every launch path).
- **Processes**: a module may declare a separate process (`process` in its
  definition; the Slack bot is one). `scripts/start.sh` starts what
  `engine/cli.ts module-processes` lists — the processes of the enabled
  modules — and names none itself. Each line is `id|entry|ready|` or
  `id|entry|waiting|<what is missing>`: a process may name a file that
  says whether it can be started (`process.ready`, exporting
  `processReadiness`; the Slack bot's is `slack/ready.ts`), and one that is
  not ready is not started — the start script prints the reason. The server
  keeps the same list in `.swarm/module-processes`
  (`engine/module-processes.ts`), rewritten at boot and whenever the config
  or a process's settings change; the start script, which stays the
  supervisor, reads it every two seconds and starts or stops processes to
  match. A process that dies by itself is started again from the same list
  after 5 s, doubling up to a minute while it keeps dying within a minute of
  its start (not when its module was switched off meanwhile, or its settings
  are no longer complete). A module that is only such a process is `standalone`: switching it
  needs no restart of the server. The server knows it runs under the start
  script from `SWARM_MODULE_SUPERVISOR=1` and words its notes accordingly.
- **Process status**: the Slack bot reports to the server every ten seconds
  (`POST /api/slack/heartbeat`: state, socket hello, last event, last error —
  no secret). The server keeps the last report in memory and treats one older
  than 35 seconds as "not running"; Settings → Slack and the module list
  (`process` in `GET /api/modules`) show it. The bot re-reads its settings
  every five seconds and signs in again when they change, so a token saved in
  Settings takes effect without a restart.
- **Client** (`ui/client/src/moduleRegistry.tsx`, `moduleApi.ts`): `GET
  /api/config` carries `moduleUi` (the tabs and sections of the running
  modules); the navigation is built from it. A module's components are in its
  client entry — `packs/<name>/client/index.tsx`, found by a build-time glob,
  or the core map for a core module — and each is a lazily loaded chunk. A tab
  stays mounted while its module is on (so its badge is live) and draws only
  when chosen.
- **Tests**: core tests are `npm run test:core`; each pack brings its own
  under `packs/<name>/tests/` (`npm run test:packs`); `npm test` runs both.
- **Installing** (`engine/pack-install.ts`, `engine/pack-cli.ts`,
  `ui/server/packs.ts`): `pack add` and Settings → Modules → Install pack
  copy a folder or clone a repository into `packs/<name>`, rewrite the
  registry and compile the pack against the core. A source is only what a
  person typed; a pack's declaration is read as text, so nothing of it runs
  before the next start; nothing is enabled by an install. The watcher that
  restarts the server under `npm start` when a file changes leaves `packs/`
  out (`ui/server/package.json`, `dev`): an install rewrites the registry the
  server loaded, and a restart then would cut off the request that asked for
  it, before its answer and its audit entry. See
  [PACKS.md](PACKS.md#installing-a-pack).

## Lifecycle (`engine/lifecycle.ts`, config `workflow`)

The lifecycle is not one fixed flow. It is a **definition** in the config —
`workflow.stages`, an ordered list — and everything that used to know stage
names reads it instead: who works a feature next, which moves an agent may
make, the board's columns, the stage labels, the tracker status of a stage,
which interrupted runs are resumed, what a run may cost, what the hand-off
timeline calls a hand-off. The engine keeps a typed core for the five stage
**kinds** and for the six fixed stages; every other stage id is free-form
(`^[a-z][a-z0-9_]{0,39}$`).

```jsonc
"workflow": {
  "template": "standard",            // minimal | standard | full | custom — which template the stages are
  "stages": [
    { "id": "analyzing", "label": "Analyzing", "kind": "agent",
      "agent": "feature-analyst",     // "" = no agent
      "next": "awaiting_approval",    // where the agent hands on to
      "back": "…",                    // where a failure / bug report sends the feature back
      "retries": 3,                   // send-backs allowed before the feature is blocked
      "recoverable": true,            // an interrupted run is resumed
      "testRounds": true,             // the stage's work is test rounds (test-start / test-finish move the feature)
      "onMissing": "block",           // agent cannot run (or none): "block" = wait for the person, "skip" = pass the stage
      "until": "pr-merged",           // the stage holds the feature while its pull requests are open
      "status": "In Progress",        // tracker status (or {transition, status}) on entry
      "artefact": "analysis",         // what the stage hands over, for the timeline
      "budgetUsd": 5 },               // cost cap of one run of the stage
    { "id": "awaiting_approval", "label": "Awaiting approval", "kind": "gate", "next": "implementing", "back": "analyzing" },
    { "id": "awaiting_answers",  "label": "Awaiting answers",  "kind": "question", "back": "analyzing" },
    { "id": "merge", "label": "Merge", "kind": "wait", "until": "pr-merged", "next": "done" }
  ]
}
```

| Kind | Who moves a feature out of it | Fields |
|---|---|---|
| `agent` | its agent: to `next`, to `back`, to a question stage, to `blocked` or `failed` | `agent`, `next`, `back`, `retries`, `recoverable`, `testRounds`, `onMissing`, `until` (`pr-merged` only), `budgetUsd` |
| `gate` | the person: approve → `next`, reject → `back`. The engine opens the pending approval (`gate-<stage id>`) when a feature enters the stage | `next`, `back` |
| `question` | the person, by answering: to `back`, or — when not set — to the stage that asked | `back` |
| `wait` | `until: "pr-merged"` — the engine, once every pull request of the feature is merged; `until: "signoff"` — the person, as at a gate | `until`, `next`, `back` |
| `terminal` | — (`done`, `canceled`, `failed`, `blocked`; listed only to rename one or give it a tracker status) | `label`, `status` |

The fixed stages `done`, `canceled`, `failed`, `blocked`, `backlog` and
`candidate` are part of every lifecycle and keep their meaning. A feature
enters at the first stage of the list.

### Templates

Three definitions are built in (`WORKFLOW_TEMPLATES`); a config that names
only `workflow.template` gets that template's stages. A new installation
starts on `standard`; the setup wizard and Settings → Workflow offer all
three, and any of them can be edited into a lifecycle of one's own
(`template: "custom"`). A template is the shape of the lifecycle — the
stages, their order, kinds and targets: giving a stage another agent (or
none) leaves the lifecycle the template's, any other edit makes it `custom`.
A version-3 config, whatever agents it set, migrates to `full`.

`testRounds` marks an agent stage whose work is test rounds
(`engine/testing.ts`): `test-start` in it opens a round of the stage itself
and `test-finish` moves the feature on the round's verdict — pass → `next`,
fail → `back`. Left out, a stage runs test rounds when the core
`testing-agent` works it (`verifying` in `full`); set it to give a test
stage to an agent of your own or a pack's.

```
minimal    [discovered] → [analyzing] → [implementing] → [in_review] → [done]

standard   [discovered] → [analyzing] → [awaiting_approval] ◀ GATE
                        → [implementing] → [review] → [in_review] → [done]
                               ▲              │
                               └── findings ──┘

full       [discovered] → [analyzing] → [awaiting_approval] ◀ GATE
                        → [implementing] → [review] → [verifying] → [in_review]
                               ▲              │            │             │ changes
                               └── findings ──┴─ bug report┴─────────────┘ requested
                        → [testing] → [awaiting_test_signoff] ◀ SIGN-OFF → [analyzing_metrics] → [done]

in all three   an agent's blocking question → [awaiting_answers] → back to [analyzing]
               [in_review] holds the feature until its pull requests are merged
               (module teamPool: team backlog → [candidate] → you claim → first stage)
```

`full` is the lifecycle the swarm had while it was fixed: same stages, same
agents, same moves, `review`, `verifying` and `analyzing_metrics` passed when
their agent cannot run. `engine/migrations/config-v3.ts` holds a frozen copy
of it and writes it into the profile of an installation from before the
change (config version 3 → 4), with the agents that file had set per stage.

Any stage can go to `[blocked]` (needs the person) or `[failed]` (with the
reason); a person can park a feature in `[backlog]` or close it.

### What the engine does with a definition

- **Validation** (`workflowProblems`; run when the config is read, when the
  Workflow section is saved, by `POST /api/workflow/check` while it is edited
  and by `engine/cli.ts workflow --check`). Refused, each with the stage and
  what is wrong: an id outside the pattern or used twice, a fixed stage's id
  taken by a stage of the flow, a field the kind does not take, a `next` /
  `back` that names no stage (with the nearest id), a stage that cannot be
  reached from the first one, no path from the first stage to `done` (or from
  a reachable stage to `done`), a first stage that is a question stage, a
  cycle whose stages are all passed without an agent or a person, and — where
  the agents are known (Settings, the CLI) — an agent with no definition.
- **Moves** (`checkMove`; `engine/cli.ts set-stage`, `patch`, and the intents).
  A move is allowed when the definition has it: from an agent stage to its
  `next`, its `back`, a question stage, `blocked` or `failed`; from a gate or
  a sign-off to `next` or `back`; from a `pr-merged` wait to `next`. An agent
  that works a stage may move a feature only out of a stage it works, and
  never with the override. `--force` is a person's override (the UI, the
  command line): any stage of the workflow, from anywhere. A stage's
  `retries` counts its send-backs in the feature's history; past the limit
  the feature goes to `blocked` with the reason instead. A refused move says
  what the definition does allow from that stage.
- **Next** (`computeNext` in `engine/workflow.ts`): an agent stage → its
  agent; a gate, a question stage or a wait → nobody, with the reason; a stage
  whose agent is missing or cannot run → passed when its `onMissing` is
  `skip`, else held for the person.
- **Stages that are gone.** A workflow edit can leave feature records in a
  stage the definition no longer has. They are kept as they are, listed by
  `workflow` (`orphaned`), reported by `next` as `orphaned` ("stage … is not
  in the current workflow"), never dispatched, shown on the board in a "Not
  in this workflow" column and in the drawer with a **Move** control (the
  `move` intent; `set-stage --force` on the command line), and can only be
  moved to a stage that exists. The tick, the board, the inbox and the server
  do not depend on a feature's stage being known.
- **Agents.** A stage agent's prompt names no stage. The renderer fills in
  `{{stage}}`, `{{stageLabel}}`, `{{nextStage}}`, `{{backStage}}` and
  `{{workflowRole}}` (the agent's place in the flow, in words) from the stage
  the workflow gives the agent, and `{{workflowStages}}`, `{{entryStage}}`,
  `{{questionStage}}`, `{{waitingStages}}`, `{{prStages}}` for any agent or
  command; `{{status:stage|next|back|<id>}}` is the tracker status of a stage.
  A stage agent the workflow gives no stage is not rendered and cannot be
  started (`renderAll` lists it under `notInWorkflow`). The agents lint
  (`engine/render.ts`) refuses a built-in stage id written out in a core
  agent or command.
- **Tracker.** The status a stage maps to is the stage's `status`;
  `tracker.statusMap`, when set, replaces the whole map (and may only name
  stages the workflow has).

## Engine model — server-side dispatch

- There is no agent team and no LLM orchestrator. The UI server runs the
  lifecycle **tick** as a deterministic loop (`ui/server/dispatch.ts`) on
  the schedule of the rule `tick` (see *Automation*), on `POST /api/tick`, and from `npm run tick` /
  `/swarm-tick`. Each tick:
  1. starts one small **discovery** run (`tracker-discovery`) that lists the
     tracker issues assigned to the user and reconciles them into
     `.swarm/features/*.json` (`engine/cli.ts reconcile`); with the module
     `teamPool` on, its fragments make the same run list the team backlog
     (`tracker.pool`) too and prune what left it (`reconcile --prune-pool`).
     With the module off the engine leaves backlog issues out of a reconcile
     and prunes nothing — an agent run because external systems are
     reached through MCP only; a failed or hung discovery does not stop the tick,
  2. drains the UI **inbox** (`.swarm/inbox/`) — answers, approvals, triggers, claims
     (`apply-intents`),
  3. flushes queued the tracker write-backs (`tracker-pending` → one `tracker-sync` run each),
  4. asks the engine who goes next (`next`; the stage → agent map is the
     workflow's, see `engine/workflow.ts`) and starts **one independent
     harness run per feature** with a next agent, through `RunRegistry` and the
     harness adapter: single-flight per feature (`step:<KEY>`), at most
     `runs.maxConcurrentSteps` at a time, the rest queued until a run ends.
- The engine state is the hand-off between specialists: an agent leaves the
  feature in a stage and the next tick starts that stage's agent. No
  `SendMessage`, no subagents, no `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`.
- The passes of a pack's modules are the same idea: the server runs the sequence (built from
  `runEach` and `stepRows` of `dispatch.ts`), each agent step is one run.
- Agents are **stateless w.r.t. each other**; the single source of truth is the
  `.swarm/` state store on disk. Agents read a feature record, do their job,
  write the record back, append to history/logs.

## Automation (`engine/automation.ts`, `ui/server/automation.ts`, config `automation`)

What starts an agent or a job, and who decides after it, is one model. Nothing
is started by a timer, by another run or by an event except through a rule of
it, and no decision is taken without a person except through one.

**Declarations.** An agent says in its frontmatter what it can be started by:

```yaml
triggers:
  supports: manual, after, event, webhook, slack   # the kinds that make sense for it
  default: manual                                  # or: stage | schedule 10m | after <id> | event <name>
  item: review-request                             # what one run is about: work-item | pull-request | review-request | none
  decisions: review.post                           # the decision points that follow it
  why: Drafts only: it never posts.                # what must stay as it is, and why
```

`agents-lint` refuses an agent without it, a `default` that is not among
`supports`, and a kind or a decision that does not exist. Jobs that are not
agents declare the same in code: the core's in `CORE_JOBS` (`tick`,
`recovery`, `directive-runner`, `inquiry-answerer`), a module's in its
definition (`jobs`, `decisions` in `engine/modules.ts`). `buildCatalog` puts
them together — for the modules that are on — into **startables** and
**decision points**; a gate and a sign-off are decision points of the stage
that has them (`gate:<stage>`, `signoff:<stage>`).

**Config.** `automation` (config version 6):

```jsonc
"automation": {
  "paused": false,                              // the global switch
  "schedule": { "every": "1h", "days": ["mon","tue","wed","thu","fri"] },  // the cadence of a schedule rule without its own
  "keepDone": "24h",                            // how long the Inbox lists what was done automatically
  "failuresToPause": 3,                         // a rule that fails this often in a row pauses itself
  "rules": {
    "<id>": {
      "enabled": true,
      "target": "<startable or decision point>",
      "trigger": { "kind": "manual" | "stage" | "schedule" | "after" | "event" | "webhook" | "slack", … },
      "policy": { … },                          // for a decision point
      "guards": { "maxPerHour": 6, "maxPerDay": 40, "dailyBudgetUsd": 5, "singleFlight": "reviews", "quietHours": { "from": "22:00", "to": "07:00", "timezone": "Europe/Paris" } },
      "dryRun": false,                          // record what it would do; do nothing
      "ask": false                              // raise an Inbox item instead of acting — a start, or a decision whose policy holds
    }
  },
  "consent": { "<id>": "<fingerprint>" },       // LOCAL file only: the rules confirmed on this machine to act outside the swarm
  "hooks": { "<id>": { "secret": "${secret:hook-<id>}", "auth": "hmac" | "bearer", "map": { "key": "issue.key", "repo": "repository", "pr": "number" } } }
}
```

Trigger fields: `schedule` — `every`, `days`, `hours {from,to,timezone}`,
`timezone`; `after` — `of` (ids), `items` (`new` | `changed` | `all`: once
for each item the finished run reported, else once); `event` — `event` and a
`filter` (`repos`, `authors`, `labels`, `statusCategories`, `requestedFrom`,
`maxChangedLines`, `maxChangedFiles`, `stages`); `webhook` — `hook`; `slack`
— `pattern` or `command`, `channel`. A rule in the config is laid over the
declared default of its target (`effectiveRules`), so `"tracker-sync": {
"ask": true }` is a whole rule. A stage's agent has the rule `stage:<stage
id>`: `stage` (the tick dispatches it — the default) or `manual` (the tick
leaves that stage alone). A definition may declare further default triggers
(`also`): each is a rule of its own, `<target>:<trigger, dashed>` — the
review-requests sync also runs `after review-poster`
(`review-requests-sync:after-review-poster`), which can be switched off like
any rule.

**Who may act outside the swarm.** Whether a rule may post, approve, write or
push without a person is not a field of the config a file can set. It is
confirmed per rule on each machine: `PUT /api/automation/rules/:id` with
`confirmOutward: true` — after the editor showed the rule's `consequence` —
writes the rule to the profile and the fingerprint of what was confirmed
(`ruleConsent`: the rule's target, trigger and policy) to
`automation.consent` in `config.local.json`. The loader
(`mergeConfigLayers` → `settleOutward`) gives a rule the allowance only when
that fingerprint matches the rule as it is now, or when it is the one default
that was automatic before the model (`pr.update-branch`). An `outward` or a
`consent` written in the profile is not read (and is reported as a warning);
a profile import strips both, lists the rules that would act outside
(`unconfirmed`, with what each would do) and leaves them switched on but not
in effect until they are confirmed here; a rule whose policy or trigger is
changed by a pull has to be confirmed again. A pack cannot switch anything of
this kind on: a decision point a module declares is never on by default
(`defaultEnabled` is dropped, and the lint names it), and a pack's job or
agent that acts outside the swarm — declared `outward`, or asking for a
capability that writes (`CAPABILITIES[..].write`) — gets its default rule
switched off, for the person to switch on and confirm.

**Events** (`EVENT_NAMES`): `item.stage`, `review.requested`,
`pr.checks_failed`, `pr.conflicts`, `pr.changes_requested`, `pr.approved`,
`pr.merged`, `backlog.candidate`, `question.answered`, `gate.decided`,
`run.failed`, `run.interrupted`, `tracker.write_back_queued`,
`issue.create_requested`. The server raises them where the fact is
established (the stage watcher, the review and pull-request snapshots when a
sync ends, the run registry, the recovery sweeper) —
`AutomationRuntime.emit`. An event whose own job must answer at once (a
queued write-back, a requested issue: `fireSync`) or after a backoff (an
interrupted run: `fire`) is still everyone's: the other rules on it are
carried out too, once per occurrence (a tick that retries a write-back
whose job has not started raises nothing new).

**Runtime** (`ui/server/automation.ts`). Whatever can be started registers a
starter (`registerStarter`); whatever can be decided registers a handler that
lists what waits and carries a decision out (`registerDecision`). The
runtime evaluates schedules on a timer, is told when a run ends (`finished` →
the `after` rules and the decisions that follow), receives events, webhook
calls and Slack messages, and for each candidate start or decision checks, in
this order: the global pause, the rule's switch and its own pause, the
trigger's window, the guards, dry run, ask-first — then acts. Each outcome
(`started`, `decided`, `dry-run`, `asked`, `skipped`, `failed`; a decision
that was undone stays `decided`, with `undo.doneAt`) is
a record in `.swarm/automation/log.jsonl` with the conditions evaluated;
`explain` re-evaluates a rule without acting. Guard counters and schedule
times are in `.swarm/automation/state.json`, rule pauses in
`.swarm/automation/paused.json` (written by the engine CLI too, so `engine
automation pause` works with the server running). A run records what started
it (`RunRecord.startedBy`: `person`, `tick`, `stage`, `schedule`, `after`,
`event`, `webhook`, `slack`, `decision`, `recovery`, with the rule id), kept
through `AsyncLocalStorage` (`ui/server/started-by.ts`) so a run chained from
an automatic one says so.

**Decisions.** A policy is evaluated on the structured result the swarm has —
the draft's verdict and findings (`evaluateReviewPost`), the analysis and its
open questions (`evaluateGate`), the last test result (`evaluateSignoff`), a
candidate's fields (`evaluateClaim`), a pull request's snapshot — and yields
conditions, each with its value. A fact that is missing is a condition that
does not hold: no auto-post without the person's `identity.codeHostLogin`,
without the author, or without the head commit of both the draft and the
request; no size limit passes on a size that is not known (pull requests
carry `additions`/`deletions` from the sync); no sign-off without a release
test whose last run passed (a run that is still going is not a result, and
the report of the tests before the pull request does not stand in for it);
no risk or size threshold without the analyst's `assessment`. The reviewer's
own verdict is not upgraded: a draft is posted as an approval only when its
verdict is `approve`, or `comment` where the policy lists it (`verdicts`).
When all hold the handler acts: the gate and
sign-off handlers enqueue the same `approve` intent a person's click does,
with `by: "automation:<rule>"`, so the item's history says who decided; the
audit log gets `automatic decision <point>` with the rule as the actor and
the facts it evaluated (`facts`: each condition and what it found). With
`ask` the rule does not act: the item goes to the Inbox with those facts, and
"Do It" re-evaluates and performs it as the person (`decision <point>
approved in the Inbox`). Decisions on one point are made one pass at a time
(a run that ended, the evaluation timer, the tick and a snapshot watcher may
all ask at once), and an item is marked before it is performed, so it is
decided once per version of it (a draft's head commit, a pull
request's head commit, a gate's opening): an Undo puts it back for the
person and the rule does not take it again, however long ago that was.
An automatic post is checked once more where it happens: the poster reads
the pull request from the code host and claims the post with that commit
(`reviews-cli claim-post --head`); the engine refuses a claim whose commit is
not the draft's, and refuses a post a rule requested when the commit is
missing.

**Tracker write-backs** are flushed by more than one job (`tracker-sync` for
one item, `pr-sync` and the analyst from the list of `engine/cli.ts
tracker-pending`). That list is the rule's: while the write-back rule is off,
asks first, is a dry run or paused, or automation is paused
(`writeBackHold`), it holds only the write-backs the person released in the
Inbox (`trackerSync.releasedAt`); one they dismissed is `skipped` and never
written. `--all` is the tick's own bookkeeping.

**Recovery** is carried out through the runtime as well. The sweeper
(`ui/server/recovery.ts`) finds interruptions and keeps the attempts and the
backoff; when one is first seen it raises `run.interrupted` for every rule
that listens, and when a resume is due it asks the runtime to carry out the
rule that starts `recovery` (`fire`). So manual, the pauses, the guards, dry
run and ask-first hold for it, each resume is an automation record, and the
Resume button stays a person's start.

**Webhooks.** `POST /api/hooks/:id` is the one mutation answered without the
server token: the hook's secret authenticates it (HMAC-SHA256 of
`<timestamp>.<body>` in `x-swarm-signature`, or a bearer token), the
timestamp must be within five minutes, a delivery id is accepted once (the
memory of deliveries is kept on disk as digests, so a replay after a restart
is refused too), and a hook takes 30 authenticated calls a minute. Who is
calling is settled first: a call that is not authenticated gets `401 not
accepted` — whatever else is wrong with it, and whether or not the hook
exists — and such calls are counted apart, per id asked for (30 a minute,
then `429`), so they neither tell which hooks exist nor use up the limit of
the sender that holds the secret.
The secret is created by the server, shown once, kept in `.swarm/secrets/`,
and referenced in the config as `${secret:…}`; no response, log line, audit
entry, automation record or trace holds it. The `Host` check of the server
applies to this route as to every other.

**Routes** (`ui/server/automation-routes.ts`): `GET /api/automation` (rules
in effect, catalog, hooks without secrets, state), `PUT
/api/automation/settings`, `POST /api/automation/pause`, `POST
/api/automation/validate`, `PUT|DELETE /api/automation/rules/:id`, `POST
/api/automation/rules/:id/pause|resume`, `GET
/api/automation/rules/:id/explain[?item=]`, `GET
/api/automation/log[?rule=&outcome=&limit=]` (with `outcome=dry-run`: the
dry-run report), `POST /api/automation/records/:id/undo|settle`, `POST
/api/automation/hooks`, `POST /api/automation/hooks/:id/rotate`, `DELETE
/api/automation/hooks/:id`, `POST /api/automation/slack` (the bot forwards a
message), `POST /api/hooks/:id`. CLI: `engine automation
list|explain|pause|resume`.

**Migration** (`engine/migrations/config-v5.ts`, 5 → 6). The cadences and
switches that were spread over the config become rules, and are then read
from there only: `schedules.tick.interval` → `rules.tick`,
`schedules.sync` → `automation.schedule`, `schedules.prSync|prConflict|
myPrsSync|myPrsStatus.interval` → the schedule of `pr-sync`,
`pr-conflict-monitor`, `my-prs-sync`, `my-prs-status` (`"0"` → the rule is
off), `reviews.syncInterval` → `review-requests-sync`,
`prs.autoUpdateBranch` → `pr.update-branch`, `recovery.auto` → `recovery`.
`schedules.<job>.model` stays where it is. The environment overrides
(`TICK_INTERVAL_MS`, `PR_SYNC_INTERVAL_MS`, `SYNC_WEEKDAYS_ONLY`,
`AUTO_UPDATE_BRANCH`, …) are laid over the block when it is read
(`automationOf`). The old keys are refused with where they went. A config of
version 5 — and one of version 4, which goes through 4 → 5 first and keeps
every one of these keys on the way — behaves after the migration exactly as
before (`tests/automation.test.ts` restates what those versions did and
compares). The backup of the file is named after the version it had
(`config.json.v5.bak`, or `.v4.bak`). A pack's own cadences move in the same
step: its `migrateConfig(layer, 5)` turns them into rules for its jobs
(docs/PACKS.md). A pack that is not installed at that moment loses nothing:
the migrated file records the version it came from and the packs that took
part (`migrated`), and the first load with a pack that is not in that record
runs that pack's part of every step since (`latePackSteps` in
engine/config.ts) — a job the old file had switched off does not start
running on its declared default.

The allowance of `pr.update-branch` to act without a confirmation (it was
automatic before) holds for that decision only: a rule under the same id
that names another target, or a trigger, needs the confirmation every other
outward rule needs.

### What starts what — every core agent and job

"Today" is what the code did before this model; the default is what a fresh
install does now, which is the same. A module's rows apply while it is on.

| Agent / job | Started before | Trigger kinds that make sense | Default | Decisions after it | What stays manual, and why |
| --- | --- | --- | --- | --- | --- |
| `tick` (job) | timer in the server; `POST /api/tick` | manual, schedule, webhook, slack | schedule 15m, every day | — | — |
| `tracker-discovery` | first step of every tick (in code) | after, schedule, manual, webhook, slack | after `tick` (the tick waits for it) | `backlog.claim` (Team backlog) — can be automatic, by filter; off | — |
| `feature-analyst`, `feature-implementer`, `code-reviewer`, `testing-agent`, `pr-manager`, `release-tester`, `metrics-analyst` | the tick, for an item in their stage | stage, manual | stage | `gate:<stage>`, `signoff:<stage>` where the workflow has them — can be automatic, by policy; off | An answer to an analyst's question: it is knowledge only the person has. `manual` on a stage makes the tick leave it alone. |
| `tracker-sync` | chained in code after a stage change queued a write-back; flushed by the tick and by `pr-sync` | event, manual | event `tracker.write_back_queued` | — (it *is* the automatic write-back; `ask` makes each one wait for a confirmation) | Tracker writes beyond the status map are not made by any rule. |
| `task-tracker-creator` | when a person asks for the tracker issue of a local task | event, manual | event `issue.create_requested` | — | The request itself: creating an issue is asked for by a person. |
| `pr-sync` | timer (shared sync cadence) | schedule, after, event, webhook, slack, manual | schedule (shared: 1h, Mon–Fri) | — | — |
| `pr-conflict-monitor` | timer (shared sync cadence) | schedule, after, event, webhook, slack, manual | schedule (shared) | — | It rebases and pushes the lifecycle's own pull-request branches, as it did; conflicts it cannot resolve become a question. |
| `recovery` (job) | at server start and when a run is found interrupted (`recovery.auto`) | manual, event | event `run.interrupted` | — | Manual = the Resume button only. The sweeper keeps the attempts and the backoff; whether it resumes is this rule (pause, guards, dry run, ask first included). |
| `directive-runner` (job) | a person's instruction for one item | manual | manual | — | It does what a person typed. |
| `inquiry-answerer` (job) | a person's question about one item | manual | manual | — | It answers a question a person asked. |
| `pool-pr-check` (Team backlog) | chained in code after discovery, at most once a day | after, schedule, manual | after `tracker-discovery` | — | — |
| `my-prs-sync` (My pull requests) | timer (shared sync cadence) | schedule, after, webhook, slack, manual | schedule (shared) | `pr.update-branch` (on, as before: a branch that is only behind), `pr.rebase`, `pr.fix-checks`, `pr.address-review` — can be automatic per kind, once per head commit; off | "Instruct" (free text) is a person's. |
| `my-prs-status` (My pull requests) | timer, off unless given an interval | schedule, after, webhook, manual | schedule 15m, **off** | the same four | — |
| `pr-doctor` (My pull requests) | a person's action on one pull request; chained in code for auto update-branch | manual | manual | — | It carries out one action; whether an action may run without a person is the `pr.*` decision that starts it. |
| `review-requests-sync` (Review requests) | timer (`reviews.syncInterval`); chained in code after a review was posted | schedule, after, webhook, slack, manual | schedule 10m; also after `review-poster` (when it posted) | — | — |
| `pr-reviewer` (Review requests) | a person (Review / Review again) | manual, after, event, webhook, slack | manual | `review.post` — can be automatic (the reviewer's verdict is approve and no blocker/major → approve); off, outward | It only drafts. |
| `review-poster` (Review requests) | a person approving a draft | manual | manual | — | It posts one draft as a person approved it or as `review.post` passed it; never from a timer or an event. A posted review cannot be undone. |
| `pr-explainer` (Review requests) | a person's question about a pull request | manual | manual | — | It answers a question a person asked. |
| the agents and jobs of a pack's module | — (a pack declares them: docs/PACKS.md, *Automation*) | as declared | as declared; never on by declaration when it acts outside the swarm | the pack's own decision points — off until the person gives one a rule | — |

Chains that were special cases in code and are rules now: discovery after
the tick, the pull-request check after discovery, `tracker-sync` on a queued
write-back, the issue creation on its request, recovery on an interrupted
run, update-branch after a pull-request sync or status poll (the decision
`pr.update-branch` starting `pr-doctor`), the review-requests sync after a
review was posted. A review draft right after the review-requests sync is
the rule `pr-reviewer` after `review-requests-sync`. No hook for "after a
sync" or "after discovery" is left in the server: a module that wants
something to follow a run declares a trigger.

## Specialist agents (`agents/`, rendered per harness)

The stage column is the one each agent has in the built-in templates; the
workflow in the config decides (an agent may be given another stage, a stage
another agent, and an agent of the installation's own or of a pack a stage of
its own). `release-tester`, `metrics-analyst` and the pre-PR stage of the
`testing-agent` are part of the `full` template only.

| Agent | Stage in the templates | Responsibility |
|-------|---------------|----------------|
| `tracker-discovery`  | (tick, step 1) | List the tracker issues assigned to the user (and the team backlog, while the module `teamPool` is on) and hand them to `engine reconcile`. Nothing else — the server does the rest of the tick. |
| `tracker-sync`       | (any) | Apply queued the tracker write-backs: status per `statusMap`, assign-to-me on claim. |
| `feature-analyst`    | analyzing | Read the tracker issue (+ comments, relations) + codebase, produce analysis, **decide which repos the feature touches**, raise blocking questions, hand on to the next stage (the approval gate, where the workflow has one). |
| `feature-implementer`| implementing | Implement **in each touched repo** (a git worktree + branch per repo), run local tests, commit. |
| `code-reviewer`      | review→verifying | Internal review of every repo's diff (incl. cross-repo consistency) before PRs are opened. |
| `testing-agent`      | verifying | Test the branch before the PR: unit, integration, e2e (local stack or an ephemeral test environment) and UI (headless browser); every case recorded with evidence in `testReport` (`engine/testing.ts`). Fail → bug report to the implementer and a new round after the fix (max `testing.maxIterations`, then blocked); pass → in_review. |
| `pr-manager`         | in_review | Open **a PR per repo**, track each review status, advance only when all are approved/merged. |
| `release-tester`     | testing | After merge: smoke-test the merged result, cover what the testing-agent couldn't, write the manual guide, hand on to the next stage (the sign-off `awaiting_test_signoff`, which leads to `analyzing_metrics`). |
| `metrics-analyst`    | analyzing_metrics | Pull metrics/logs, assess health, flag regressions. Skipped when no logs or metrics connector is enabled. |
| `my-prs-sync` / `my-prs-status` / `pr-doctor` | (module `myPullRequests`) | Snapshot the user's open PRs; carry out requested PR actions. |
| `pool-pr-check`      | (module `teamPool`) | Read-only: which backlog candidates already have a pull request. |
| `review-requests-sync` / `pr-reviewer` / `review-poster` / `pr-explainer` | (module `reviewRequests`) | List review requests; draft a review; post the draft the person approved; answer a question about a pull request. |

Agents reach every external service through MCP servers that are configured
as **connectors** (next section). The engine and the server make no calls to
those services themselves.

### Connectors (`engine/connectors.ts`, config `connectors`)

A connector is one MCP server plus a statement of what it is good for:

- `kind` (tracker, codehost, ci, observability, cloud, docs, testenv, generic)
  and a `provider` label;
- `mcp`: `http`/`sse` with `url` and `headers`, or `stdio` with `command`,
  `args` and `env` (started without a shell). Values may contain
  `${secret:NAME}` (an entry of `secrets`) and `${env:NAME}`; a header or env
  variable that carries a credential must use one;
- `capabilities`: abstract capability → the tool names on that server that
  provide it (`tracker.issue.get` → the server's own tool name). The core vocabulary
  is `CAPABILITIES` in `engine/connectors.ts`; a pack adds its own ids;
- `notes`: per capability, how to do it on this server (for prompts);
- `enabled`, and `toolsConfirmed: false` while the map is a template that has
  not been checked against the server's tool list;
- `toolAliases` (optional): tool-name prefixes the server uses interchangeably
  (prefix → its other spelling), so a tool used under one name counts as used
  under the other.

The connector's id is the MCP server name the harness sees. `resolveCapabilities`
turns a capability list into concrete tool ids (in the harness's naming, e.g.
`mcp__<id>__<tool>` for Claude Code), the fewest servers that provide them, and
the capabilities nothing provides.

Presets are data files in `engine/connector-presets/` — `browser`, a blank
`generic-mcp`, and one per provider: `jira`, `linear`, `github`, `gitlab`,
`jenkins`, `github-actions`, `splunk`, `grafana` (logs and metrics),
`opensearch`, `elasticsearch`, `aws-cloudwatch` (logs, metrics, alarms) and
`aws` (read-only resource lookups) — plus the presets a pack ships in
`packs/<name>/connector-presets/` (for instance a company gateway: one
server, many capabilities). A provider preset is written for one documented
MCP server and holds:

- `connector`: the MCP entry (transport, address or command, the headers or
  env the server needs, credentials as `${secret:NAME}`), the capability map
  and, per capability, the usage `notes` an agent reads in its prompt — the
  query language, field names, the "assigned to me" idiom, how a status
  changes, how results page, and for a tracker how its issue data maps to the
  engine's normalised issue (below);
- `server`: the server's name, the documentation pages it was written from
  (`docs`) and when they were read (`checked`); `setup`: the steps a person
  takes;
- `tools`: for every mapped tool name a provenance marker —
  `confirmed-from-docs` with the page (`source`, one of `server.docs`) or
  `to-be-confirmed` when the documentation does not name it;
- `settings.tracker` (tracker presets): the tracker settings that go with it
  — key pattern, issue URL template, status categories, stage → status map —
  which Settings offers to apply. Applying is planned, not a merge
  (`engine/tracker-preset.ts` `planTrackerSettings`): the editor shows every
  setting that would change and saves only after a confirmation. An issue
  address that is set is kept and one with `REPLACE-ME` in it is never
  written (the Workflow section refuses it too); the status map is merged
  stage by stage, with the stored entries winning on the same tracker; a
  change of tracker replaces the key pattern and the status categories.

`validateConnectorPreset` checks all of that (`tests/presets.test.ts` runs it
on every preset). A provider preset is off and `toolsConfirmed: false` until a
test against the real server: documentation is not the server a person
connects. A fresh install has no connectors.

Reconciling a map with a server (`engine/tool-match.ts`, pure, shared with the
client): `reconcileTools(capabilities, discoveredTools)` gives, per mapped tool
name, `exact` (the server has it), `closest` (it does not, and this discovered
tool is the nearest name — `getIssue` for `get_issue`, `jira_get_issue` for
`get_issue`) or `missing` (nothing alike; the nearest few are listed as
alternatives). A capability map is an agent's tool allowlist, so likeness of
names is not enough: a discovered tool is suggested, or listed as an
alternative, only when it does the same kind of thing (`sameAction`: the
leading verbs are of one class — `get`/`list`/`read`/`search` read, `delete`/
`remove` delete, `merge`/`accept` merge … — and no other verb sets them
apart). `get_merge_request` is never answered with `accept_merge_request`;
such a tool can only be picked by hand from the discovered list.
`applySuggestions` (the "use the closest matches" button) applies the same
rule to whatever it is given. The connector test returns the result as
`capabilityCheck.reconcile`, computed on the scrubbed tool names.
In Settings the editor shows each mapped name as "from the docs", "to be
confirmed" or, after a test, "on the server" / "not on the server"; a name
that is not there has a button that replaces it with the suggestion ("Use
…"), one that applies every suggestion, and the discovered tools are buttons
that add a tool to the capability being edited.

Endpoints (`ui/server/connectors.ts`): list/create/update/delete connectors,
list presets, the harness's own servers and the two listings of a
harness-provided connector (below), `POST /api/connectors/:id/test` (connects with a small MCP
client, `ui/server/mcp-client.ts`, and returns the tools, the latency and how
the capability map compares, reconciled name by name; or the error), and write-only secrets
(`PUT /api/secrets/:name` stores a value in `.swarm/secrets/` with mode 0600
and keeps a reference in the local config; `GET` returns status only).

#### Connectors the harness provides (`source: "harness"`)

Many developers already have their tracker, code host and other services
connected in the harness itself — an MCP server added to Claude Code and
signed in there, an entry in Codex's config. A connector can say "this is the
one my harness already has" instead of declaring the server again:

```json
"tracker": {
  "kind": "tracker", "provider": "…", "enabled": true,
  "source": "harness", "harness": "claude-code", "server": "my-tracker",
  "capabilities": { "tracker.issue.get": ["get_issue"] },
  "listed": { "at": "2026-03-04T05:06:07.000Z", "via": "direct", "tools": ["get_issue", "…"] }
}
```

- `source: "harness"`, `harness` (a harness id) and `server` (the server's
  name as that harness knows it) take the place of `mcp`: there is no MCP
  entry and no secret in the swarm. Everything else stays — kind, provider,
  preset, capability map, notes, aliases, enabled. A preset applied with this
  source keeps its capability map and notes; its MCP entry and secrets are
  not used (`harnessConnectorFromPreset`).
- `listed` is the server's tool list as it was last read, names only, with
  the time and how (`direct`, `harness`, `manual`). Only a listing writes it;
  a request cannot. It is dropped when the connector is pointed at another
  server and when a profile is exported. `toolsConfirmed` of such a connector
  is derived from it on every save (every mapped tool is listed), never
  taken from a request.
- A test of a draft (the editor's Test, `POST /api/connectors/test`) lists
  the tools the same way and stores nothing; the server process remembers
  that list for fifteen minutes (by harness and server, names only) and the
  Save that follows takes it as `listed`, so the connector is not tested
  twice.
- A preset applied with this source is saved **enabled** (a preset used as
  it is is saved switched off, because its address and secrets have to be
  filled in first; here there is nothing to fill in).
- **One server name, one server.** In a run a declared connector is the MCP
  server named by its id and a harness-provided one is the server named
  `server`. The config check (`checkServerNames`) refuses two *enabled*
  connectors that would meet under one name — a harness's server with the
  name of a declared connector's id (compared as written and as a harness
  writes it in a tool id), or two different servers of one harness that are
  written the same in a tool id. Several connectors may name the *same*
  server of a harness (a gateway that is tracker and code host): the run is
  given that server once, with the tools of all of them, and each tool is
  shown under the connector whose capability map has it
  (`connectorOfServer` with the tool name).
- The audit log records such a connector with `source`, `harness` and
  `server` — not the command, environment or transport of the preset it was
  made from, which it does not use (`ui/server/audit.ts`).

**Validity** (`connectorReadiness`, pure, on the config alone): such a
connector provides nothing until `listed` is there, and then every capability
whose mapped tools are all in the list (a `toolAliases` spelling counts).
`connectedCapabilities` — which the capability gate, the launch gate, the
resolver and the setup check all read — counts exactly that, so each of them
accepts the connector once it is listed and names what is missing otherwise:
the gate's reason and the setup check's detail carry `harnessConnectorProblems`
("connector 'x' uses server 's' of h, whose tools have not been listed yet",
"tracker.issue.update is mapped to "save_issue", which server 's' of h does
not have"), and loading the config gives the same as warnings.

**Discovery** (`HarnessAdapter.discoverMcpServers`, shared code in
`ui/server/harness/mcp-discovery.ts`; `GET /api/connectors/harness-servers`):
the adapter says which MCP servers the harness has — name, transport, address
or command line with anything that could be a credential masked, scope, and
how its tools can be listed. Model-free:

- Claude Code — its configuration files: `~/.claude.json` → `mcpServers`
  (user scope) and `projects["<checkout>"].mcpServers` (local scope), and
  `<checkout>/.mcp.json` (project scope); `CLAUDE_CONFIG_DIR` moves the first.
  The narrower scope wins for a name in several. Worked out from the
  installed CLI (`claude mcp --help`, `claude mcp list --help`, the files
  `claude mcp add --scope …` writes). With `probe`, `claude mcp list` is run
  as well: it adds each server's connection state and the servers that are
  in no file (the account's connectors, a plugin's servers). It connects to
  every server to do so, so it runs only when asked ("Check Connection
  State"). A server that is in no file is listed but cannot be attached (see
  Runs below).
- Codex — the `[mcp_servers.*]` tables of `$CODEX_HOME/config.toml`, read by
  a small TOML reader for exactly those tables. From the documentation the
  adapter already cites; **not verified against a CLI**, and the result says
  so (`verified: false`).
- A harness that cannot report gets a field for the server's name.

**Listing the tools.** Test (`POST /api/connectors/:id/test`) reads the
server's entry from the harness's configuration at that moment
(`harnessMcpEntry` — the one place a credential of the harness is in memory)
and, when the entry is enough to reach the server — a stdio command (after
the command line is confirmed, credentials masked), an http address with
static headers — lists the tools with the swarm's own MCP client. No model,
no harness. An http address without headers is tried the same way; a refusal
(401/403) means the sign-in is the harness's. In that case, and for an entry
that names an OAuth client, the answer is `needsHarness: true` with the cost
note, and nothing is started. `POST /api/connectors/:id/list-through-harness`
with `confirm: true` — the button "List Through The Harness", never anything
implicit — performs one minimal invocation of the harness
(`HarnessAdapter.toolLister`): for Claude Code `claude -p` given only that
server under the strict list, with `--tools ""`, the `dontAsk` permission
mode, the fast tier and a $0.05 cap; the first event of its stream-json
output names the session's tools and each server's state, and the process is
stopped as soon as that event is read. Codex has no such path (its output
does not name the tools); `PUT /api/connectors/:id/listed` takes a tool list
typed in by hand for that case. Either way the capability map is reconciled
with the tools exactly as for any connector, and the list is stored in
`listed`. The card shows it with its age and a Refresh.

**Runs.** The resolver names such a connector's tools by the harness's own
server name (`CapabilityBinding.server`; Claude Code writes a name's other
characters as `_` in a tool id, `claudeServerKey`), so the per-agent
allowlist still names only the mapped tools.

- Claude Code keeps `--strict-mcp-config`. The run's `--mcp-config` file —
  the private per-run file the adapter already writes for secrets — holds the
  harness's **own entry** for that server, read at launch, under the
  harness's own name; every other server of the user's configuration stays
  out as before. The recorded launch policy holds a placeholder for it
  (`{"type": "harness-provided"}`), never the entry. Seen from the CLI's help
  (`--strict-mcp-config`: "Only use MCP servers from --mcp-config"); that a
  sign-in the CLI holds for a server (OAuth) is used for the same name and
  entry given this way was **not confirmed** — "List Through The Harness"
  uses the very same mechanism, so it shows whether it does on a given
  machine. Also not confirmed, for the same reason (no model run where this
  was written): that the first event already names the tools of a server
  that is still connecting (the lister then answers "was still connecting"
  and the list can be typed in by hand), and that stopping the process at
  that event always comes before a model call (hence the cost cap). A
  server that is in no configuration file (an account connector, a plugin's
  server) has no entry to give and cannot be attached: under the strict list
  a run has only the servers of its `--mcp-config` file, and the CLI offers
  no way to let one such server through by name. Discovery shows them (after
  "Check Connection State") with that reason; adding the server to the
  harness itself at user scope makes it usable.
- Codex leaves the server's entry in effect: `--ignore-user-config` is not
  passed for such a run, the server gets `enabled_tools` like any other, and
  every other server of the user's configuration gets
  `mcp_servers.<name>.enabled=false`. Which servers those are is read from
  the configuration the run's own environment points at (`CODEX_HOME` of the
  environment the run is started with — the launch policy is given it, and
  `buildCommand` works the list out again from the environment it really
  starts the CLI with). A `-c mcp_servers.<id>.…` setting is merged into a
  table of that name in the user's file, so a run whose declared connector
  has the name of one of the user's own servers is refused at launch with
  the connector to rename. The user's other settings apply to that run; the
  isolation note and the policy's warnings say so. From the documentation,
  not verified.

A connector that another harness provides does not exist on this one
(`connectorsForHarness`): it is not resolved, rendered or attached there.
Harness selection (`select.ts` `unusable`, filled in by `chooseHarness`)
skips a harness on which a required capability would be missing only for
that reason — "tracker.issue.get is provided by the connector 'x', which only
the harness h has" — so a fallback to such a harness is skipped and, with no
other in the chain, the launch is refused with that reason. The judgement
is the capability gate's (`harnessUnusable`): a local task (a feature
without a tracker issue) is not refused for a tracker capability, and a
launch that names its harness (a resume) is judged for that one harness
(`pinnedHarnessRefusal`) — recovery then starts the work fresh on a harness
that can run it instead of resuming. In a run's trace
and on the run page a tool of the harness's server is shown under the
connector that names it (`connectorTool`), like any other.

**Credentials.** Nothing of the harness's entry is stored in the swarm
config, returned by the API or logged: discovery answers with masked
addresses and command lines only; an error or a tool name that comes back
from a connection made with the entry is scrubbed of the entry's values
(`entrySecretValues`); the entry is written only to a run's private 0600
file, which is deleted when the run ends. A run that was given the entry may
echo its values in a tool result or an error: the redactor a run's trace and
log views are stored with knows them too (`harnessEntrySecrets`, read from
the harness's configuration at that moment, never kept)
(`tests/harness-connectors.test.ts`).

### Harnesses, selection and fallbacks (`ui/server/harness/`)

Two adapters are registered: **Claude Code** (`claude-code.ts`) and the
**OpenAI Codex CLI** (`codex.ts`). Both implement `HarnessAdapter`
(`types.ts`): `detect`, `models` (tier → model, price table), `renderAgent`,
`renderMcpConfig`, `renderGuard`, `launchPolicy` / `explainPolicy`,
`buildCommand`, `parseLine` / `parseLog` (to the normalised `RunEvent`
stream), `classifyEnd`, `readUsage`, `finalResult`, `canResume`, `cancel`.
Each adapter states what its CLI can do in `capabilities`; the Codex adapter
also says how each flag was established (`evidence`: from documentation, or
unknown — an unknown flag is `false`). Its header comment is the record of the
spike: what was read, where, and what stayed unknown. The Codex CLI was not
installed where the adapter was written, so nothing in it is verified against
`codex exec --help` or a real run.

**Selection** (`select.ts`, applied in `RunRegistry.launch`). The order to try:

1. the launch itself, when it names a harness — a resume is pinned to the
   harness that owns the session, and nothing else is tried;
2. config `harness.agents.<agent>.harness`, else the agent definition's
   `harness:`, else config `harness.default`;
3. then the fallbacks: config `harness.agents.<agent>.fallbacks`, else the
   definition's `fallbacks:`, else config `harness.fallbacks`.

A harness in that chain is passed over when this build does not have it, when
its CLI is not on the server's PATH, or when it lacks what the agent needs.
The one requirement today: an agent with the `subagents` ability needs a
harness with native sub-agents. When nothing in the chain has what the agent
needs the launch is refused with the reason (like a missing connector
capability); when nothing is installed the first of the chain is launched and
fails visibly. The run record carries `harness`, and `harnessSkipped` when
something was passed over; both are shown under Runs, and the choice
with its reasons in Agent Settings.

**Fallback.** When a run ends on a transient failure (rate limit, overload,
outage, network — not a killed run, a task error, a stop or a limit) or its
CLI cannot be started, the next usable harness of the chain takes the task
over as a **fresh run**: same prompt plus a note saying which run it takes
over from, why that one ended, and to check the engine state and the
worktrees before acting. It is never a resume — a session belongs to the
harness that made it. The first run gets `supersededBy`, the second
`fallbackOf`; the caller's `onExit` fires once, for the run that finally
carried the task. Each harness is tried once. A launch that names its harness
gets no fallback; recovery (`recovery.ts`) pins a resume to the interrupted
run's own harness and lets a fresh recovery run be chosen like any launch.

**Agents that used sub-agents.** No core agent dispatches sub-agents:
lifecycle specialists and module passes are separate runs chained by the server
(`dispatch.ts`), so all of them run on either harness. A pack's agent that declares the
`subagents` ability — or a core agent a pack's fragment adds it to — stays on
a harness with native sub-agents (Claude Code).

**Codex launch** (`codex exec --json … -`, prompt on stdin):

- *Agent.* There are no agent files: the canonical definition is rendered to
  one text (`renderInlinePrompt`) and written before the task on stdin.
  Connector tools are named `<connector>/<tool>`.
- *Model.* `--model` from config `harnesses.codex.tiers`; a tier with no model
  runs on the CLI's default model with a reasoning effort per tier
  (fast→low, standard→medium, reasoning→high). A Claude model alias on a
  launch ("haiku", "sonnet", "opus") is read as its tier.
- *MCP.* One `-c mcp_servers.<connector>.<key>=…` per setting, with
  `--ignore-user-config` so the user's own servers are not loaded. That the
  run then has *only* these servers was not established (a project's
  `.codex/config.toml` may add some), so `capabilities.strictMcp` is false.
  Header values and a stdio server's environment never go on the command
  line, whatever the server's own environment holds: each value is put in a
  variable of the CLI process named `SWARM_MCP_…`, unique per server and
  header or variable, and the entry names it. A header uses
  `env_http_headers`. A stdio server is started through
  `ui/server/harness/mcp-env.mjs`, which turns `NAME=SWARM_MCP_…` pairs into
  the names the server expects and forwards nothing else under the prefix;
  so a name the server process already has (`PATH`, a token of the user's)
  is neither overwritten nor a reason to write a value inline. A credential
  inside a URL or an argument has no such indirection — keep credentials in
  headers or env.
- *Credentials and the model's commands.* Those variables are in the CLI's
  environment, and by the documented default (`shell_environment_policy`,
  `ignore_default_excludes = true`) the commands the model runs inherit it.
  The run is therefore started with
  `shell_environment_policy.exclude=["SWARM_MCP_*"]`. This rests on the
  documentation and was not confirmed against a CLI; Agent Settings says so
  for every agent that has connectors. With the sandbox switched off a
  command can read another process's environment regardless.
- *Tools.* Each connector is limited with `enabled_tools` to the tools the
  run's capabilities resolve to. Codex has no allowlist for its built-in
  tools (shell, file edits); those are bounded by the sandbox. This is
  **weaker isolation** than Claude Code's per-tool allowlist and is shown as
  such in Agent Settings (`policy.isolation`: `connector-tools`; `server-set`
  when `runs.restrictJobTools` is off; `none` when `runs.strictMcp` is off).
- *Guard.* The permission policy becomes a sandbox mode — `read-only` for an
  agent whose abilities only read, `workspace-write` otherwise (writable: the
  checkout, the data directory, the project checkouts and their worktree
  directory; network on for git) — plus `approval_policy="never"`: nobody is
  there to approve, so what the sandbox does not allow fails. Config
  `harnesses.codex.sandbox` / `.networkAccess` override it;
  `danger-full-access` is never chosen by default. The push guard below is
  environment and applies to every harness.
- *Resume.* `codex exec … resume <session id> -`, with the flags of a new run
  before `resume`. The CLI reference lists no flags for `exec resume` beyond
  its own three; the placement follows the CLI's public source (the global
  flags, `--sandbox` inherited from `exec`, `-c` at every level) and was not
  run. The CLI assigns the session id; it is read from the log. Where the CLI keeps sessions is not documented
  in what was read, so `canResume` only says yes when it finds a session file
  under `$CODEX_HOME/sessions`; otherwise recovery starts a fresh run.

**Engine-side limits** (`watchdog.ts`, enforced by the registry's timer for
every running run, also after a restart — the limits are on the run record):

- *Budget.* A harness without a cost cap (`capabilities.budgetCap` false)
  reports tokens, not cost. Cost is computed from config
  `harnesses.<id>.prices` (USD per million tokens per model: `input`,
  `cachedInput`, `output`, `cacheWrite`; the entry `default` prices any other
  model). When the computed cost passes the run's budget (`runs.budgetsUsd`)
  the run is stopped and ends `failed` with the reason. Codex reports usage
  only when a turn completes, and an `exec` run is usually one turn, so
  inside a turn the watchdog works on the adapter's estimate
  (`estimateUsage`): about four characters per token over what the log shows
  of the open turn, the whole conversation read again after every tool call.
  It cannot see what the log does not show (the CLI's own instructions, tool
  schemas, hidden reasoning), so it is a floor; a run stopped on it says
  "estimated cost", and its record's usage is marked `estimated`. Without a
  price the cost is 0 and nothing can be enforced (Agent Settings says so).
- *Wall clock.* `runs.timeoutMinutes.<agent>`, else
  `runs.defaultTimeoutMinutes`, else none for a harness that caps cost itself
  and 120 minutes for one that does not. A run past it is stopped and ends
  `failed`.

A run stopped at either limit is marked on its record (`limitStop`). No
fallback harness takes it over, and the recovery sweeper does not resume or
re-run it — each attempt would start with a new budget and a new clock.
Instead the feature is failed with the reason and waits for a person: raise
the limit, then Retry. (Claude Code's own cost cap is not marked this way:
its runs are recovered as before.)

### How headless runs are launched (`ui/server/runs.ts` → `launchPolicy`)

Which harness runs an agent is decided per launch (see *Harnesses, selection
and fallbacks* above). What follows
is the Claude Code adapter; the Codex adapter's launch is described under
*Harnesses, selection and fallbacks*.

Every run the Claude Code adapter starts is `claude -p` with:

- **`--agent <name>`** when `.claude/agents/<name>.md` exists, so that file's
  `tools:` allowlist and `model:` really apply. Without it the prompt could only
  say "act as X", and the run would load every tool of every MCP server the
  harness knows, which costs tokens on every turn. Lifecycle specialists
  are separate runs, each started with its own definition, so each gets its
  own `tools:` and `model:`.
- **`--max-budget-usd`**: a per-agent cap of about 3× the highest cost seen per
  agent. A run that hits it ends `failed` (reason "Reached maximum budget"),
  not `interrupted`, so recovery doesn't resume it into the same cap.
- **`--fallback-model`**: opus→sonnet, sonnet→haiku, haiku→sonnet when the main
  model is overloaded.
- **`--effort low`** for the haiku sync and status jobs only. Runs that dispatch
  subagents keep the default effort.
- **`--setting-sources project`**: no user hooks, plugins or statusline. Agent
  teams are not used (and not enabled).
- **`--strict-mcp-config`**: only connectors. An agent with a definition gets
  the enabled connectors its tool list names. A run without a definition gets
  the connectors that provide its capability list (`ui/server/job-capabilities.ts`,
  config `runs.capabilities`), and none when it has no list. Claude Code's own
  MCP configuration is not read. When a connector refers to a secret, or has
  headers, an environment, arguments or a URL with a query, the resolved
  config is written to a private file under `.swarm/run/mcp/` for the life of
  the run instead of being put on the command line; it is never part of the
  run record.
- **`--permission-mode dontAsk --allowedTools …`** for a run without an agent
  definition (it has no `tools:` list to limit it): the built-in tools of
  `runs.jobTools` plus the connector tools its capabilities resolve to; any
  other tool is refused. The connectors' usage notes for those capabilities
  are appended to its prompt. Runs started with `--agent` keep
  `bypassPermissions` and their definition's list.
- **`--exclude-dynamic-system-prompt-sections`**: runs share a cacheable
  prompt prefix.
- **Resume = `--resume <old> --fork-session --session-id <new>`**: the
  interrupted transcript is never modified.

You can override any of this in `.swarm/config.json` → `runs`. Keys:
`agentMode`, `strictMcp`, `projectSettingsOnly` and `fallback` (each `false`
turns that part off), plus `budgetsUsd` (per agent; `0` = no cap),
`defaultBudgetUsd`, `effort`, `maxConcurrentSteps` (feature steps running at
the same time, default 3), `pushGuard`, `capabilities`, `jobTools` and
`restrictJobTools` (`false` = no allowlist for runs without a definition),
`timeoutMinutes` (per agent) and `defaultTimeoutMinutes`. The server reads it at every launch,
so no restart is needed.

Guardrail (push guard). Inside swarm runs (`SWARM_RUN_ID` set) two things
are refused: any push to the default branch, and a force push that is not a
leased one. Interactive sessions are not affected. `RunRegistry` gives every
run three layers (config `runs.pushGuard`, default on):

- **Git hooks, through the run's environment — the layer the guard rests on.**
  `GIT_CONFIG_COUNT/KEY/VALUE` set `core.hooksPath` to
  `scripts/push-guard/hooks` for every git command of the run, in every
  repository and worktree, whichever `git` binary the agent's shell finds. It
  does not depend on PATH, so it holds in a login shell (`bash -lc`,
  `zsh -lc`; macOS `path_helper` puts `/usr/bin` first) and for git called by
  absolute path. `hooks/pre-push` sees the refs really being updated and
  refuses
  - the default branch (`main`, `master`, the remote's HEAD branch, and
    `projects[].defaultBranch` via `SWARM_PROTECTED_BRANCHES`) — also for a
    bare `git push`;
  - a rewrite (non-fast-forward update) of a branch that is not where the
    checkout last fetched it. That is the check `--force-with-lease` makes,
    applied to what the push does instead of how it was spelled: `--force`,
    `+ref`, an alias, a configured `remote.<name>.push = +…` (which makes
    git skip the lease even under `--force-with-lease`). A rewrite of a
    branch that is exactly where it was last fetched passes — it drops
    nothing the checkout has not seen, which is all a lease guarantees.

  The repository's own hooks keep running: every hook in that directory hands
  over to the hook git would have run without the override (the repository's
  configured `core.hooksPath`, else `.git/hooks`). Needs git 2.31 or newer.
- **`git` wrapper first on PATH** (`scripts/push-guard/bin/git`): refuses
  `--force`/`-f`/`+ref`/`--mirror` and `--no-verify` on the command line with
  a clear message, before anything is sent, and passes its own
  `-c core.hooksPath` for the push. Only as good as PATH order and the
  command line; the hooks above cover the rest.
- **Claude Code:** `.claude/settings.json` keeps the `PreToolUse` hook
  `scripts/guard-bash.sh`, which checks the command text.

For runs the server does not start, `scripts/push-guard/install.sh <checkout>`
installs the pre-push hook into a repository.

It guards against mistakes, not against an agent that deliberately overrides
`core.hooksPath` or clears its environment.

## State store (`.swarm/`)

- `config.json` — the installation's profile (tracker, code host, projects,
  workflow, schedules, harness choices, connectors, modules, packs);
  `config.local.json` — this machine's values (identity, checkout paths,
  server address, secret references). Both are read and written only through
  `engine/config.ts`; neither is committed.
- `features/<KEY>.json` — one record per tracker issue or local task (schema
  in `engine/state.ts`; `schema` is the record's version, see *State versions*).
- `inbox/<ts>-<id>.json` — intents from the UI and the Slack bot (answer,
  approve, reject, trigger, stop, claim, close, …). Drained by `apply-intents`
  on each tick and right after a UI action.
- `runs.json` — the run registry (the last 300 runs: agent, harness, target,
  status, usage); `logs/run-<id>.log` — each run's raw event stream;
  `traces/<runId>/` — the run's normalised trace (see *Run traces*);
  `traces/human.json` — which gates and questions were written to which
  run's trace (see *The inbox*).
- `run/mcp/` — per-run MCP config files for runs whose connectors carry
  credentials (mode 0600, removed when the run ends).
- `secrets/<name>` — stored secret values (mode 0600); `server-token` — the
  API token (mode 0600).
- `automation/` — what automation did (`log.jsonl`), its counters and
  schedule times (`state.json`), the rules that are paused (`paused.json`).
- `audit.log` — settings changes and automatic decisions; `onboarding.json` — whether the wizard was
  skipped; `agent-versions/` — saved versions of edited agent definitions.
- `evidence/<KEY>/<round>/` — test evidence files; `ondemand/` — on-demand
  runs; `prs/`, `reviews/` — pull-request snapshots and review drafts;
  a module of a pack keeps its own directory.

The store is plain JSON files so both the agents (file tools) and the UI server
(Node fs) read/write the same data with no database.

### Multi-repo features

`config.projects` is a list of `{name, repo, …}` (checkout `path` in the local file); `engine/cli.ts repos` prints it resolved. A feature is **not** tied to one repo:
the analyst records the subset it touches in `feature.repos`, and per-repo
implementation state (branch / worktree / PR) lives in `feature.work[]` — one
`WorkItem` per repo. So a single cross-repo feature drives a coordinated branch
and PR in each repo, and only advances past review once **all** of its PRs are
approved/merged. `cli.ts patch` merges `work[]` by `repo`, letting the
implementer and pr-manager update one repo's entry without disturbing the others.

## UI — interactive control panel (`ui/`)

- **Server** (`ui/server`, Fastify, `index.ts`): binds `server.host` /
  `server.port` (loopback by default) and requires the bearer token on every
  route except `/health`. It serves the feature store (`/api/features`, SSE
  on changes to `.swarm/`), takes intents (`POST /api/intents` writes an
  inbox file and applies it at once), runs the tick (`/api/tick`), keeps the
  run registry (`/api/runs`, logs, usage, stop, traces and their export),
  the inbox (`/api/inbox`, below), and serves settings,
  connectors, secrets, onboarding, harness detection, repos, schedules, the
  audit log, on-demand runs and the routes of the enabled modules. On start it creates the data directory and the token,
  migrates an older config, renders the agents for the installed harnesses,
  and re-adopts runs that survived a restart.
- **Client** (`ui/client`, Vite + React, plain CSS, no UI library). The
  source is laid out by screen:

  | Directory | What it holds |
  | --- | --- |
  | `src/shell/` | the frame: navigation (`navModel.ts`, `Nav.tsx`), status strip, command palette, the path router (`router.ts`, `useRoute.ts`), themes and `tokens.css` |
  | `src/work/` | the workflow as the server describes it (`workflow.ts`), the board and its list view (`Board.tsx`, `boardModel.ts`), the activity strip (`activity.ts`, `ActivityStrip.tsx`), the hand-off timeline (`handoff.ts`, `HandoffTimeline.tsx`), the line of a run's latest step (`lastStep.ts`), the state marks shared by the screens (`marks.tsx`) |
  | `src/inbox/` | the Inbox screen (`Inbox.tsx`), an item's outcomes as buttons (`ItemActions.tsx`, also used on the run page), its model (`inboxModel.ts`) and the poll of `/api/inbox` (`useInbox.ts`) |
  | `src/run/` | the run page (below), run controls (`controls.ts`), compare (`compareModel.ts`, `Compare.tsx`) |
  | `src/settings/` | the Settings page (`Settings.tsx`: navigation, search, unsaved-changes guard, Appearance), its sections, connectors and harnesses at a glance (`coverage.ts`, `Overview.tsx`), the workflow editor (below: `WorkflowStudio.tsx`, `WorkflowCanvas.tsx`, `WorkflowPanel.tsx`, `WorkflowEditor.tsx`, `workflowGraph.ts`, `workflowModel.ts`; the read-only diagram of the List view is `WorkflowDiagram.tsx`), the setup wizard |
  | `src/graph/` | what the run graph and the workflow canvas share: boxes, the view arithmetic and the keyboard walk (`view.ts`), measuring, panning and zooming (`useCanvasView.ts`), the zoom bar (`CanvasTools.tsx`), the styles of the ground and of a box (`graph.css`) |
  | `src/cost/` | the cost explorer (Insights) |
  | `src/components/` | the screens written before the redesign that live inside the shell unchanged in behaviour: the work item drawer, the runs list and flows, Repos, On demand, Agent Settings |
  | `src/modules/<id>/` | the screens of the core modules `teamPool`, `myPullRequests` and `reviewRequests`: each directory has an `index.tsx` that default-exports its tabs, its components, hooks and API calls, and its own style sheet (`modules/shared.css` holds the few classes these views share with each other and the core does not use; each imports it, so it is loaded with the first of them that is on). A module may also give `workItemActions`: buttons for the drawer of a work item, shown while the module runs — the team backlog's Claim and Dismiss. Loaded on demand through `moduleRegistry.tsx`; no file outside the directory imports from it (a pack may: `client/` code of a pack that builds on the review screen) |
  | `packs/*/client/` | the tabs of enabled modules, registered through `moduleRegistry.tsx` |

  Navigation has five items and a Modules group. **Work**: the board (what
  needs the person first, then a column per stage an agent works, then
  done, parked and failed — or a sortable list), with an activity strip
  above it — one lane per running run on a time axis that ends at now, each
  a link to its run, with the line of the run's latest step — and cards that
  show the live run, what waits on the person (a link to the inbox item)
  and the cost so far; Repos; the tab of a module that sits in Work (group
  `work`: the team backlog); the work item drawer (analysis,
  questions, gates, hand-offs, diff, test report, recovery). **Runs**: the
  runs list, the run page, compare, flows, On demand. **Inbox**. **Insights**:
  usage, the cost explorer and the dashboards of enabled modules.
  **Settings**, with the setup wizard. **Modules**: the other tabs of
  enabled modules (the pull-request list, review requests, a pack's tabs);
  with no module on the group is not shown. A module tab that needs the work
  items (to list candidates, to open the item a pull request belongs to)
  reads them from `workItems.tsx`, a context the shell provides; it sets its
  own navigation badges (`setNav`) and raises its own alerts (`host.alert`),
  so the shell holds no data of a module.
  Every screen has an address (`shell/router.ts`: `/work/item/<key>`,
  `/runs/<runId>?node=<step>`, `/runs/compare?a=<id>&b=<id>`,
  `/inbox/<item>`, `/settings/<section>` …), so it can be linked to and
  back/forward work; the earlier `#tab` addresses redirect. Colours, type,
  spacing, radius and elevation are CSS custom properties
  (`shell/tokens.css`) with a light and a dark theme chosen by `data-theme`
  on `<html>` (the system's by default; Settings → Appearance) and a
  comfortable or compact density chosen by `data-density` (compact tightens
  the spacing and type tokens); both choices are kept in the browser. Every
  style sheet reads tokens only (`tests/ui/tokens.test.ts`). A state is
  always an icon and a word, never a colour alone.
  Markdown from agents, tools and error messages is rendered through an
  allowlist (`components/sanitizeHtml.ts`): only the tags and attributes
  Markdown can mean are written out, links and images only with an http(s),
  mail or relative address, everything else as text.
  In development Vite serves it on `server.clientPort` (default 5173) and
  proxies `/api` to the server, adding the token; the built client is served
  by the server itself.
- The UI never talks to agents. It reads state and writes intents; the tick
  (or a `trigger` intent) acts on them.

### The workflow the UI draws (`ui/server/workflow-view.ts`, `ui/client/src/work/workflow.ts`)

`GET /api/config` carries `lifecycle`, worked out from the workflow by
`lifecycleOf`: the template it is, the stages in order (id, label, kind, the
agent that works it, whether it waits on the person and for what, where it
leads, what it hands over, where a "no" sends the work back, whether it is
passed when its agent cannot run), the fixed stages, the stage work enters
at, the stages that wait for the person, those a feature may be finished by
hand from, and the board's columns — "Needs you", one column per stage an
agent works or that waits for something outside, one shared "No agent" column
for stages no agent works (only when there are any), then done, backlog,
failed, and "Not in this workflow" for records whose stage the definition no
longer has. The client holds no stage list, no label table and no agent
table of its own: the board's columns, the stage badges (label and colour by
kind), the stage rail, the hand-off timeline (what is a bounce back, what an
edge is labelled), the drawer, the inbox, the run page and the Slack texts
are drawn from this, so a workflow edit changes them when the config is read
again (after a save in Settings, without a restart).

**Settings → Workflow** edits the definition. There is one draft — the
stage list as the config holds it, in the section's form — and two views of
it, switchable without losing an edit: the **canvas** (the default) and the
**List** (the default below 720px, and the choice is kept in the browser).

- `workflowModel.ts` is the editor's logic, pure and tested without a page:
  every edit either view makes is a function from a stage list to a stage
  list — `insertStage` (a step of a kind on a connection, before the first
  stage or at the end of a branch; the neighbours are rewired),
  `removeStageById` (what handed on to it hands on to what it handed on to;
  what sent work back to it is pointed at a given target or left without
  one), `removalImpact` (the work items in the stage and the stages that
  send back to it: what is asked before a removal), `moveStageTo` /
  `shiftStage` (reorder), `retarget`, `withKind`, `renameStage` and
  `renameProblem` (why an id cannot be given; both views apply an id as a
  whole, on leaving the field or Enter — `StageIdField` in `bits.tsx` —
  never per keystroke, so an id typed through another stage's rewires
  nothing),
  `fromTemplate` / `templateOf` ("custom" when the stages are no
  template's), `followStatusMap` (the tracker status of a renamed or
  removed stage); the history that undo and redo walk (`record`, `undo`,
  `redo`; the letters typed into one field are one step); and `problemsOf`,
  which sorts the server's problems and warnings to the stage — and the
  connection — each is about.
- `workflowGraph.ts` lays the draft out as a graph, as pure as the run
  graph's layout: the way through from the first stage along `next` in a
  row, `wrap` boxes to a line (`wrapFor(width)`: as many as fit at
  `READABLE_SCALE`; `fitWrap`: the count that shows the whole graph
  largest, which is what Fit asks for), what is off the way under the stage
  it belongs to, the fixed stages apart, a "+" handle per forward
  connection. Every connection has a line of its own: send-backs within a
  line are arcs over it at their own heights, entering side by side;
  between two lines the connection that goes on and each send-back to an
  earlier line have a track each and their own point of entry (one that
  skips a line runs up the left margin). Below the lifecycle is the
  Automations lane (`automationModel.ts` → `laneGroups`): boxes with titles
  and triggers on up to two lines, a chain that goes on from a box of
  another row drawn as a line from that box, and a `drive` line from the
  lifecycle tick to the lifecycle's heading. Each box carries a column and
  a row, which is what the arrow keys walk.
- `WorkflowCanvas.tsx` draws that graph on the run graph's ground
  (`src/graph/`: the same pan, zoom, fit, box styles and roving focus) and
  makes no edit itself: "+" (a menu of kinds), "−", dragging a box onto a
  "+", Delete and Alt + arrow are asked of the page. It opens at the
  reading size on the lifecycle (again when a template is loaded), and the
  "+" menu is placed in the window, above its "+" where there is no room
  below. `WorkflowPanel.tsx` is the side panel — laid over the right of the
  canvas, so selecting a box shifts nothing, and the canvas brings the
  selected box into the part left uncovered; a fixed sheet from the bottom
  below 900px, where the canvas is scrolled to the top of the page first —
  with every field the List
  has, a connection's meaning and retargeting, and the automation rule of a
  stage, a decision or a lane box (`AutomationPanel` with `inline`: the same
  form, check and outward confirmation as the dialog). `WorkflowStudio.tsx`
  joins them: the bar (view, template, undo, redo, check state), the
  problems strip, and the dialogs asked before a removal that strands work
  items or cuts send-backs and before a template replaces unsaved edits
  (`Dialog` in `bits.tsx` takes the focus, keeps Tab inside, closes on
  Escape and gives the focus back).
- `WorkflowEditor.tsx` is the List: one row per stage, with the diagram and
  the Automations lane under it as before.

Neither view holds a rule of its own: every change is sent to
`POST /api/workflow/check`, which runs what a save runs and returns the
problems (marked on the box or the connection each names, and listed) and
the lifecycle the definition would make. Save is off while a problem of the
workflow remains. A save goes through `PUT /api/settings/workflow` and is in
effect at once: the server reads the config per request, and re-renders the
agents for the new definition. The section's meta carries `stageItems` (the
work items in each stage), which is what the removal warning reads.
Automation rules are kept under a stage's id and saved by their own button,
so a stage's rule can be set once the stage is stored.

### Hand-offs (`ui/client/src/work/handoff.ts`)

A work item's hand-off timeline (the drawer's **Hand-Offs** section, and
Runs → Flows) is built from `GET /api/flows/:key` (`ui/server/flows.ts`: the
runs that worked on the item, the sub-agents inside them, and the stage
moves of its history) plus the item's pending gates and open questions:

- a **run** node per agent run or sub-agent — agent, status, stage, the
  stage moves it made and who made them, duration, cost (or that it is not
  reported, or part of the parent run) — linking to the run page (a
  sub-agent: to its step inside the run);
- a **gate** node where a person left a waiting stage (answered, approved,
  rejected, with the note), and a pending one for what waits now, linking
  to the inbox item;
- a **move** node for a stage move no run made (parked, resumed, retried,
  closed);
- an **edge** between consecutive nodes, labelled with what the stage that
  was left hands over (analysis, diff, review verdict, test report …); a
  move to an earlier stage is a bounce back and is drawn and named as one.
  The labels are the stage's artefact name in the server's workflow; the
  engine records no artefact per hand-off.

The stage rail above it lists every stage the item was in, in lifecycle
order, with repeat visits and the number of bounces.

### The inbox (`ui/server/inbox.ts`, `ui/client/src/inbox/`)

`GET /api/inbox` → `{ items, counts }`: everything that waits on the
person, built by the pure `buildInbox(features, runs, connectors)`:

| Kind | From | Outcomes |
| --- | --- | --- |
| `question` | an open question of a work item | answer |
| `gate` | a pending approval gate | approve, reject (optional note) |
| `signoff` | a pending gate of a tested work item | sign off, send back |
| `failed` | a work item in `failed`, or whose recovery gave up | retry, park, close; resume the step |
| `blocked` | a work item in `blocked`, or held for a missing capability | retry / try again, open the connectors |
| `connector` | an enabled connector whose secret or variable is not there | open the connectors |

An item carries the request (Markdown; an error, a reason or a note that
came from a run is put in a fenced block, so it is shown as text), context
(stage, analysis or test summary or error, the last run; the screen adds
the work item's diff, read when opened), since when it waits (a connector
problem: since it was first seen), and its actions: an
intent for `POST /api/intents`, the resume of an interrupted step
(`POST /api/features/:key/recover`), or an address in the app. Nothing new
can be done through the inbox: every outcome is an endpoint that existed,
with that endpoint's guards. Counts (parked items apart) feed the
navigation badge and the status strip.

A gate or a question is also a step of the run that raised it:
`HumanTrace` (same file) appends `human.request` to that run's trace when
it first sees the pending gate or open question, and `human.response` (the
answer, who gave it) once it is decided — on every inbox read, after an
intent is applied, when a run ends and when the feature store changes. What
was written is kept in `.swarm/traces/human.json`, so a restart writes
nothing twice; a gate already decided when first seen is left alone. The
item's id (`gate:<key>:<gateId>`, `question:<key>:<questionId>`) is the id
of the trace events the first time it is asked. Gate ids are fixed per work
item, so a gate that is rejected and raised again is asked again: the
ledger counts the round, the events of round *n* carry `<item>#<n>`, and
they go to the trace of the run that raised it that time. The inbox item
links to the step of the round that waits now
(`/runs/<runId>?node=human:<item>[#<n>]`) — only when that request was
written to a trace — and every round's step names the same inbox item
(`/inbox/<item>`). On the run page a human step that waits carries the
item's outcomes as buttons (the same control as in the inbox); a decided
one shows the answer and who gave it. A decision is hours or days after
the run: the step's own duration is how long the person took, and its
place on the run's time axis ends with the run.
A decision taken through `POST /api/intents` is recorded in the audit log
(kind, work item, gate or question id, who — never the text).

### The run page (`ui/client/src/run/`)

`/runs/<runId>?node=<step>` shows one run. Everything on it is a projection
of one model, so a step selected in one view is the same step in the others:

- `traceModel.ts` — the trace events as they arrive (`applyEvents`: by
  `seq`, so an overlapping page adds nothing; a turn written in pieces is
  put together; streamed text is kept until its block arrives) and the tree
  of steps (`buildTree`): the run, its model turns, each turn's tool calls,
  a sub-agent's turns under the call that dispatched it, human requests and
  notes — with times, tokens, cost and error counts rolled up to parents. A
  cost is `known`, `partial` or `unknown`, never a partial sum given as a
  total. The tree is rebuilt from the kept events on each batch (linear in
  the steps); the events themselves are never read again. The events are
  not trusted to have their shape: one without a `seq` or without the id
  its type needs is skipped, a field of the wrong type is dropped
  (`cleanEvent`: an object where a text belongs is never handed to the page
  as a text), a missing field is read as empty (`llm.turn`
  without `blocks`, `run.ended` without `totals` or `subagents` — read
  through `runTotals` and `subagentStats` — an `annotation` without
  `text`), so a malformed or half-written trace is drawn as far as it goes.
  `llm.delta` carries `parentStepId`, so a turn first seen as streamed text
  is under its sub-agent before the turn's own event arrives.
- `runStream.ts` (`TraceFollower`), `useTrace.ts` — the pages that exist
  (`/trace?after=<seq>`), then the server-sent stream from the cursor while
  the run is live. Events between two paints are applied together. A broken
  stream is closed, and after a wait (1s, 2s … 15s) the follower reads what
  it missed from its cursor and opens the stream again with `after=<seq>`;
  `reset` drops what was read, `end` closes. The wait grows with each
  attempt in a row and starts over only when the stream has delivered a
  frame — not when a page loads or the stream merely opens.
- `rows.ts`, `Waterfall.tsx` — the timeline: an ARIA treegrid (one row holds
  the focus; arrow keys, Home, End, page keys; Right and Left open and close
  a parent), bars on a time axis that can be zoomed, and row windowing: only
  the rows in view are in the page.
- `graphLayout.ts`, `GraphCanvas.tsx` — the graph. The layout is a pure,
  deterministic walk of the tree: columns are steps of the chain (a turn,
  its calls stacked in the next column, the next turn), rows are stacks and
  the lanes of opened sub-agents; the agent's model and connectors hang
  under it. Aggregated mode is one node per model, connector, tool and
  sub-agent type. Nodes are positioned boxes (buttons, in run order), edges
  are SVG paths, pan and zoom are one CSS transform; nodes out of sight are
  not in the page, and a lane draws at most 400 steps (the latest) with a
  "showing N of M" control. No graph library. The keyboard has a roving
  focus: one node is in the Tab order (`focusStop`), the arrow keys, Home
  and End move over the layout's columns and rows (`graphKey`, which reaches
  every node), and the node that holds the focus is always in the page
  (`mounted`) and panned into sight. Steps with no node — notes, calls and
  results under no model turn — are counted (`Graph.omitted`) and the page
  says so.
  What is not about a run lives in `src/graph/` and is shared with the
  workflow canvas of Settings: the box geometry, the view arithmetic
  (`fitView`, `reveal`, `zoomAt`), `focusStop` and `graphKey` in `view.ts`
  (`graphLayout.ts` re-exports them); the hook that measures the canvas and
  pans and zooms it (`useCanvasView.ts`); the zoom bar (`CanvasTools.tsx`);
  and the `.gc` / `.gn` / `.ge` styles (`graph.css`, loaded before `run.css`).
- `traceSearch.ts` — filters (tool, connector, errors only, text over names,
  inputs, results, text and reasoning); a match is shown with its parents.
- `Inspector.tsx` — the selected step; payloads over the inline limit are
  fetched from `/trace/blob/<ref>` on request.
- `RunPage.tsx` — the page: header (`summary.ts`), views, keys (`G`, `T`,
  `D`, `/`), follow for live runs, the live region.
- `shell/ErrorBoundary.tsx` — round each routed screen, each module tab and
  the open work item in `App.tsx`: an error thrown while one renders shows a
  message with a retry there, and is forgotten when the address changes.
- `controls.ts` — what can be done to the run, each through an endpoint
  that existed: **Stop** a run that is going (`POST /api/runs/:id/stop`);
  **Resume** an interrupted lifecycle step (`POST /api/features/:key/recover`),
  offered only when the run's harness has the `resume` capability
  (`GET /api/harnesses`); **Retry** when the run ended short and its work
  item is failed or blocked (`retry` intent). A control that cannot be used
  now is shown off with the reason. There is no message box: neither
  adapter can deliver a message into a run that is going, and the capability
  set has no flag for it.
- `compareModel.ts`, `Compare.tsx` — `/runs/compare?a=<id>&b=<id>`: two runs
  (offered: the other runs of the same agent) figure by figure — status,
  harness, model, duration, tokens by kind, cost, turns, tool calls,
  failures — with B against A in absolute and percent, and the tool mix as
  calls and share per tool. No difference is computed from a cost that is
  unknown or partial, or from the duration of a run still going.
- **Export JSON** in the header downloads `/api/runs/:id/trace/export`.
- A board card and an activity lane show a live run's latest step from
  `GET /api/runs/:id/trace/last-step` (`work/lastStep.ts`, one poller per
  run): the server reads the end of the trace only, so the cost does not
  grow with the run.

Tests: `tests/ui/run.test.ts` runs the fixture logs of both harnesses
through the server's trace builder and checks the model, the layout, the
follower (also against the server's own handlers) and the components
rendered to static markup. `tests/ui/work.test.ts` covers hand-offs, the
activity strip, the board (columns from the server's workflow), the inbox,
deciding on a run's human step and the Markdown allowlist;
`tests/ui/steer.test.ts` Settings (search, unsaved changes, coverage, the
harness probe, the workflow diagram, density), run controls and compare;
`tests/ui/workflow-canvas.test.ts` the workflow editor — the model (a step
put at every place of every template, removal with rewiring and send-backs,
reorder, undo and redo, templates, problems sorted to boxes and
connections), the layout, and the markup of the canvas, panel and bar;
`tests/inbox.test.ts` the server's inbox, the human events on a real trace
store and the export. None of them draws anything: they check structure and
behaviour, not appearance.

### Run traces (`ui/server/trace.ts`, `trace-store.ts`, `trace-routes.ts`)

A run's trace is its log as one normalised, sequence-numbered event stream,
the same for every harness: `run.started`, `llm.turn`, `llm.delta`,
`tool.call` / `tool.result` (paired by id), `subagent.started` /
`subagent.ended`, `human.request` / `human.response`, `annotation`,
`run.ended`. It is built from the events the harness adapters already
produce (`parseLine`), so a new harness needs no trace code of its own.

- **Shape.** Every event has `seq` (1, 2, 3 … per run), `ts` and `tsSource`:
  `harness` (the log line carried a time), `observed` (when the server read
  the line of a live run) or `estimated` (a log read afterwards: lines are
  placed between the run's start and end by their position). An event with
  the same `type` and `id` as an earlier one replaces it — an open turn is
  written as `partial` before each tool call and again when it closes —
  so a reader keeps the last event per id. A later `llm.turn` does not
  repeat the blocks already written: its `blocks` start at `blocksFrom`, and
  the reader puts them there (`latestEvents` does both). The stream is
  therefore linear in the size of the log, also when one turn spans the
  whole run (Codex). Every `tool.call` has an `id` and a `name` and every
  `tool.result` an `id`; a log line that names none gets `anon-<n>`.
- **Tokens and cost.** A turn carries the tokens the harness reported for it
  (per message on Claude Code, per turn on Codex) and `costSource`:
  `computed` (tokens × the model's price in config `harnesses.<id>.prices`,
  or the price recorded at launch), or `unknown` — never zero. `run.ended`
  carries the totals the harness reported (`reported`), else the sum of the
  turns marked `partial: true` when the run did not finish.
- **Payloads.** Tool inputs, results, prompts and text are stored redacted:
  the values of the configured secrets, connector credentials and the server
  token (the same `redact` the connector tests use); whatever is under a
  key that names a credential (`accessToken`, `client_secret`, `dbPassword`
  …, text or not, nested or not); and credentials recognisable by how they
  are written (`maskCredentials`): an `Authorization` header, a bearer or
  basic credential, a password in an address or after `-u`, `NAME=value`
  and `"name": "value"` (JSON text included) where the name is a
  credential's, tokens of a known shape, private keys. The second and third
  are heuristics: a secret that is neither configured nor written like one
  is stored as it is. A config change (a secret added in Settings) takes
  effect at once and rebuilds the traces of the running runs. A payload
  over 8 KB is cut to a preview with its full `size` and a `blobRef`; the
  whole (redacted) payload is fetched separately.
- **Beside the trace.** The same redactor (`TraceStore.logRedactor`) is on
  everything else the server shows of a run's log: the activity feeds of the
  log views (`GET /api/runs/<id>/log`, `/api/features/<key>/runlog`, a pull
  request action's log — each text and tool input redacted before it is
  summarised or cut), the texts of a hand-off timeline (`/api/flows/<key>`),
  and a run's `endReason`, which is stored redacted on its record
  (`RunRegistry.redactReasonsWith`). The log file itself is not changed.
- **Streamed text.** `llm.delta` opens the turn of the message being written;
  the assistant message that follows is that turn (one turn, not two),
  whatever its id.
- **Connectors.** A tool call whose name is an MCP tool carries `connector`
  and `tool` (from the adapter's `parseToolId`).
- **Store.** `.swarm/traces/<runId>/`: `events.jsonl`, `meta.json` (how much
  of the log is covered, the epoch), `launch.json` (prompt, tools,
  connectors — recorded at launch, redacted), `times.jsonl` (when each line
  of a live run was seen), `blobs/`. The events are on disk only: in memory
  a trace is the position of each event in `events.jsonl` (and, for a
  running run, the builder's state), and a read takes the bytes of the
  events asked for. A live run is read incrementally; a run recorded before
  traces existed, or whose trace was removed, is built from its log the
  first time it is opened. When a rebuild changes events already handed
  out, the `epoch` goes up and readers start again. A trace gets
  `run.ended` when its run is *recorded* as ended, not when its process is
  seen to be gone.
- **Retention** (config `runs.traces`): `maxRuns` (default 300) and
  `maxAgeDays` (default 30). A removed trace is rebuilt on demand while the
  run's log exists.
- **API** (bearer token, like every route): `GET /api/runs/:id/trace?after=<seq>&epoch=<n>&limit=<n>`
  → `{ runId, epoch, lastSeq, live, final, events, more }`, cut at `limit`
  events and about 4 MB; with an `epoch` that is no longer the trace's (or a
  cursor past its end) the answer starts from the first event and says
  `reset: true`. `GET /api/runs/:id/trace/blob/:ref`.
  `GET /api/runs/:id/trace/stream?after=<seq>&epoch=<n>` — server-sent
  events `trace` (a page; the SSE id is `<epoch>:<seq>`, so `Last-Event-ID`
  resumes in the right build of the trace), `reset` (the reader's events no
  longer stand: drop them, the trace follows from its start) and `end`. The
  stream waits for the connection to drain before it reads the next page.
  `GET /api/runs/:id/trace/export[?blobs=1]` — the whole stored trace as one
  JSON document (`format: "swarm-trace"`, `version`, `runId`, `epoch`,
  `live`, `exportedAt`, `events`), sent as an attachment. It is what the
  store holds, so what was redacted at write time is redacted in the export
  too; with `blobs=1` the payloads stored apart are included under `blobs`
  by their `blobRef`, up to a size cap (`blobsOmitted` counts the rest).
  `GET /api/runs/:id/trace/last-step` → `{ runId, epoch, lastSeq, live,
  final, line? }` — the latest step (a tool call, the model's text, a
  request to a person, the end) as one line of at most 120 characters. It
  reads the trace backwards from its end, 40 events at a time and at most
  400 back the first time; after that only what was added since (kept per
  run in memory), and nothing when the trace has not grown.
- `human.request` / `human.response` are written through the store's
  `append` by the inbox (`HumanTrace`, see *The inbox*): events added from
  outside the run are marked `external` and survive a rebuild of the trace.

## Tracker (`engine/tracker.ts`, config `tracker`)

The engine knows no tracker product. Config `tracker` describes the one in use:

- `provider` / `label` — what it is called (shown in the UI and prompts);
- `team`, `project` — the user's scope;
- `issueUrlTemplate` — the address of an issue page with `{key}`;
- `keyPattern` — what an issue key looks like. Every place that recognises a
  key (server routes, PR titles and branches, the Slack bot, the client) uses
  it through `isIssueKey` / `issueKeyRegex` in `engine/config.ts`;
- `assigned` `{excludeCategories, query}` and `pool`
  `{teams, categories, unassignedOnly, limit, query}` — which issues discovery
  lists. `query` is an optional provider-native query handed to the agent as is;
- `statusMap` — stage → where the issue goes: a status name, or
  `{transition, status}` for a tracker that moves issues by workflow transition
  (Jira). Omitted = a generic built-in map;
- `statusCategories` — the provider's own status or category names for each of
  the six neutral categories `triage`, `backlog`, `unstarted`, `started`,
  `completed`, `canceled`.

**Normalised issue.** `cli.ts reconcile` (and `link-issue`) take issues in one
shape, whatever the tracker:

```
{ key, id?, url?, title, team?, project?,
  status?, statusCategory?,          // name as shown; one of the six categories
  priority?,                         // 0 none · 1 urgent · 2 high · 3 medium · 4 low
  labels?, parent?, branch?, assignee?,
  createdAt?, updatedAt?,
  source?: "assigned" | "team-pool" }
```

`issueToFields` maps it onto the feature record (`issueId`, `issueUrl`,
`trackerStatus`, `trackerStatusCategory`, `gitBranchName`, `parentKey`, …) and
works out a missing category from the status name and `statusCategories`. How
a given tracker's data becomes this shape is not in engine code: it is in the
usage notes of the connector that provides `tracker.issue.list` (see the
`linear` and `jira` presets).

### Write-backs

The engine never calls the tracker. Every `transition()` into a stage listed in
`tracker.statusMap` queues `feature.trackerSync = {target?, transition?, status:"pending"}`
(a claim also sets `assignToMe`). `cli.ts tracker-pending` lists the queue, and the
`tracker-sync` agent applies it and records done/failed. It runs on every tick,
every pr-sync pass, and right after Mark done or Claim. Legacy records with no tracker
issue never queue.

How the agent applies one depends on the tracker, and is said by capabilities,
not by product: a queued `transition` is performed with
`tracker.issue.transition` (after `tracker.status.list` gives the transitions
open from the issue's current status), a queued `target` status name is set
with `tracker.issue.update`; `tracker-sync` needs one of the two. A
Jira-shaped config therefore has a status map of `{transition, status}`
entries and `statusCategories` naming Jira's three category keys (`new`,
`indeterminate`, `done`); a Linear-shaped one has status names. Both are
driven through every stage against a recording fake in
`tests/lifecycle.test.ts`.

### CI, logs, metrics and cloud reads

No core prompt names a CI or observability product, or one code host's
command-line client for builds (`engine/render.ts` `FORBIDDEN_LITERALS` and
`tests/neutral-lint.test.ts` enforce it). Agents ask for `ci.runs.read`,
`ci.logs.read`, `ci.rerun` (re-run a finished build — a write, distinct from
`ci.runs.trigger`), `logs.query`, `metrics.query`, `alerts.read` and
`cloud.resources.read`; the connector's usage notes carry the query language
and the idioms. When one is not connected the prompt says so and the agent
falls back to what it has: `pr-doctor` reads the checks on the pull request
and reproduces a failure locally, `release-tester` and `testing-agent` report
the check as blocked, `metrics-analyst`'s stage is skipped.

### When a capability is not connected (`capabilityGate` in `engine/agents.ts`)

An agent definition lists `capabilities.required` (alternatives joined with
`|`) and `optional`, and says with `onMissing` what happens when a required
one is provided by no enabled connector. The decision is made by the engine,
before any run is started:

- `block` (the default): the agent is not started. For a lifecycle stage,
  `next` reports the feature with the reason and the capability to connect;
  for a job (discovery, PR sync, a step of a module's pass) the launch is refused with the
  same text, and the tick summary says `discovery: "not started"`.
- `skip-stage`: `next` moves the feature past the stage and records why — a
  history entry by `engine` and a log line naming the missing capability.
  Only a stage whose definition allows it is passed (`onMissing: "skip"` in
  `workflow.stages`; in the built-in templates: `review`, `verifying` and
  `analyzing_metrics`, stages that check something which already exists);
  anywhere else the policy falls back to blocking. The metrics stage on an
  installation with no logs or metrics connector is the usual case. Such a
  stage is passed the same way, with the reason recorded, when the workflow
  leaves it without an agent (`"agent": ""`); any other stage without an
  agent waits.
- `degrade`: the agent runs, and its rendered prompt says which capabilities
  are missing and what to do instead.

Tracker capabilities are not required for a feature that is not on the
tracker (a local task). Optional capabilities never stop a run: the rendered
*Tools in this environment* section simply lists what is there.

A pack may keep a company's own way where its profile connects no tool: a
profile that maps no `ci.rerun` gives its agents no write tool, and a pack
fragment (`packs/<name>/fragments/pr-doctor/…`) can tell `pr-doctor` to re-run
flaky jobs with the code host's command-line client instead.

## Code host (`engine/codehost.ts`, config `codeHost`)

Everything that depends on the code host's conventions is in one module:
parsing and formatting PR references (`owner/repo#n`, PR URLs), building repo,
branch, commit and PR addresses, review-URL checks, reading `owner/repo` from a
git remote, stripping the default organisation for display, team slugs and
labels, and search-syntax hints for prompts. `codeHostOf({provider, host, org})`
returns it; the engine, the server, the Slack bot and the client (which bundles
the same file) all go through it. GitHub (github.com or a self-hosted `host`)
is the only implemented provider (`codeHost.provider` accepts nothing else);
no other file names a host or an organisation. The `gitlab` connector preset
gives agents GitLab's tools, but addresses and references would still be
built the GitHub way: GitLab is not supported end to end.

## State versions (`engine/migrations/`)

Records carry `schema` (`STATE_VERSION`). Older shapes are upgraded when read
and written back in the current shape on the next save, so a data dir written
by an earlier version keeps working: feature records, queued intents,
on-demand runs, test environments and PR snapshots (`migrations/state.ts`).
Config files are versioned the same way, one step per version
(`migrations/config-v1.ts` for version 1 → 2; `migrations/config-v2.ts` for
2 → 3, which switches on the modules `teamPool`, `myPullRequests` and
`reviewRequests` in the profile of an installation that had them built in;
`migrations/config-v3.ts` for 3 → 4, which writes the lifecycle such an
installation ran — the `full` template, with the agents the file had set per
stage — into `workflow.stages`, and drops `gateAfterAnalysis`, a switch the
engine never read; `migrations/config-v4.ts` for 4 → 5, the first version in
which a module that used to be part of the core comes from a pack: the file
keeps that module's switch and its settings block as they are, and until its
pack is installed the loader reports "module <id> is configured but its pack
is not installed — install it or remove the block" instead of failing;
`migrations/config-v5.ts` for 5 → 6, which turns the cadences and switches
of `schedules`, `reviews`, `prs` and `recovery` into the rules of
`automation`, see *Automation*),
with a `.v<N>.bak` copy of each file written before the first rewrite; a
profile with no `version` is refused, not guessed at. A profile import goes
through the same steps (`migrateProfileLayer`): an export of an earlier
version is imported in today's shape, and one without a version is refused. The old CLI command names
(`linear-creates`, `claim-linear-create`, `link-linear`,
`fail-linear-create`) still work as deprecated aliases, and a queued
`create-linear` intent is read as `create-issue`. Everything that knows an earlier shape is in that directory and nowhere else.

## My pull requests — module `myPullRequests` (`engine/prs.ts`, `engine/prs-cli.ts`, `ui/server/prs.ts`, `.swarm/prs/`)

An optional module, independent of the feature lifecycle: `my-prs-sync` (read-only, code-host
tools) snapshots every open PR the user authored, with checks, merge state and
review. The user requests actions (update-branch, rebase, fix-checks,
address-review, instruct). `ui/server/prs.ts` runs `pr-doctor` single-flight
per PR, and when one action exits it launches the next queued action for that
PR. An action whose agent exits without recording an outcome is marked failed.
`start-action` refuses anything not `queued`, so two runs can't take the same
action.

## Settings and first-run setup (`engine/settings.ts`, `ui/server/settings.ts`, `ui/client/src/settings/`)

The config (`engine/config.ts`) is cut into sections — environment,
harnesses, connectors, projects, workflow, schedules, modules, server — each
a set of top-level keys. `GET /api/settings/<section>` returns the effective
value, which file each key is written to and read-only facts for the form;
`PUT` validates the whole resulting config and answers 400 with
`errors: [{path, message}]`, or saves and reports `changed`, `warnings` and
`restartNeeded` (module switches and the server address are read at boot).
Identity, the server address and project checkout paths go to
`.swarm/config.local.json`; everything else to the profile. Connectors and
agents keep their item-level routes (`/api/connectors`, `/api/agent-settings`);
secrets are write-only (`PUT /api/secrets/<name>`) and appear nowhere else.

- `GET /api/harnesses` — each registered adapter's `detect()` (a PATH lookup)
  plus `<cli> --version`; no run is started.
- `POST /api/harnesses/:id/probe` — the same for one harness, now, as a
  verdict: `{ ok, ms, checkedAt, checks: [{ name, ok, detail }] }` (on the
  server's PATH; answers when asked for its version). The **Run probe**
  button of Settings → Harnesses. It starts no run either.
- `GET /api/onboarding` — the wizard's steps with `done`/`detail`: harness,
  tracker connector, code-host connector, connectors tested (optional),
  project, identity, status map, modules (optional). Skipping is remembered in
  `.swarm/onboarding.json`. The client opens the wizard in place of an empty
  board while an essential is missing and it was not skipped, and on "Resume
  setup" whatever the board holds; once open it stays until it is closed, so
  the optional steps after the last essential one are reachable.
- `GET /api/profile/export`, `POST /api/profile/import` — the committable
  profile: no secrets, identity, server address or machine paths; a home
  prefix becomes `${env:HOME}`, and a value that still has a machine path
  anywhere in it (a connector's command, argument, environment, URL or header;
  a build command; a list item) is left out, noted and listed by config path
  in `omitted`. Import replaces the profile layer only and runs the section
  checks as well as the schema; a profile of an earlier config version is
  migrated first (reported in `warnings`), one without a version is a 400. It reports what it would delete (`removed`),
  and keeps this install's own value at each `omitted` path (`kept`), so an
  export imports back into its own install without loss.
- stdio connectors — create, a change of command/arguments, a draft test and
  a profile import answer 409 `needsConfirmation` with the exact `argv` until
  the request echoes it back as `confirmArgv`. An import is judged on the
  merged config (local file included). Processes are spawned without a shell.
- `ui/server/audit.ts` — every mutating request under `/api/settings`,
  `/api/connectors`, `/api/secrets`, `/api/agent-settings`, `/api/repos`,
  `/api/profile`, `/api/onboarding`, `/api/schedules` appends a line to
  `.swarm/audit.log` (0600, written by `engine/audit.ts`): time, actor, route,
  target, status, changed config paths. The target comes from the URL and,
  where the route names its item in the body, from a few named fields: the
  connector id, preset and transport, and for stdio the command line (`commands`:
  argv with references left as references and a pasted credential masked,
  environment by name) — for refused requests too. Bodies and secret values
  are never logged. The CLI's `profile-import` writes an entry as well.
  `/api/slack` is audited the same way (a save records which of the bot's
  settings it carried, by name); the bot's heartbeat is not a change and is
  left out.
  `GET /api/audit` reads it.

## Platforms and a new environment

- **Addresses.** `server.host`, `server.port` and `server.clientPort` are
  config (local file); `HOST`, `PORT` and `SWARM_CLIENT_PORT` override them.
  `scripts/start.sh` reads the ports from the config, exports them for the
  processes it starts and names the ones it took from there in
  `SWARM_FROM_CONFIG`, so the server can tell them from ports fixed by the
  environment (`setByEnvironment`). Settings → Server shows which is in
  effect, reports a changed port as waiting for a restart, and refuses to
  put the server and the control panel on one port (as does the script).
  `engine/server-config.ts` is the one place that resolves them, for the
  server, the Vite config, the Slack bot and `scripts/start.sh`.
- **Data directory.** `SWARM_DATA_DIR` (children also get it as `SWARM_ROOT`,
  its earlier name).
- **Scripts.** `scripts/*.sh` and the push guard run under bash 3.2+ on macOS
  and Linux. A utility only one of the two has (`lsof`, `pgrep`, `curl`,
  `jq`, `ss`) is used only behind a `command -v` check with a fallback, in
  most places Node itself (`tests/fresh-clone.test.ts` enforces this).
- **Start at login.** `scripts/autostart.ts` installs a LaunchAgent (macOS)
  or a systemd user unit (Linux). On Windows it prints the Task Scheduler
  step to do by hand.
- **Notifications.** `ui/server/notify.ts` sends a desktop notification
  where a tool for it exists and does nothing elsewhere.
- **Windows.** Not supported natively and not tested: the start script, the
  push guard and the hook scripts are bash, and runs are stopped by process
  group. Under WSL the Linux path applies.

Three tests hold the claim that nothing of one installation is needed:

- `tests/e2e.test.ts` clones the committed tree (the demo pack is found in
  its packs folder and enabled nowhere: none of its routes, agents or jobs
  exists), starts the
  server on a blank data directory, sets it up through the HTTP API only
  (secrets, a tracker and a code-host connector pointed at stand-in MCP
  servers, Test, identity, a project, the status map, a second harness for
  two agents) and takes one issue from discovery to done. `claude` and
  `codex` on PATH are a scripted stand-in (`tests/fixtures/fake-harness.mjs`)
  that is started through the real adapters and does what each agent's
  definition instructs; it reports a deviation when a definition no longer
  instructs a step. The test checks the tracker's recorded write-backs, the
  skipped metrics stage, the push guard inside a run, and that no credential
  reaches a command line, a config file or a log.
- `tests/fresh-clone.test.ts` runs `npm start` in a clean clone — once with
  the ports in the environment, once with nothing but `server.port` and
  `server.clientPort` in the config — and checks the token, the rendered
  agents, the API, the control panel through the dev server, a clean stop,
  and the client build.
- `tests/neutral-lint.test.ts` scans the whole committed tree — tests, docs,
  migrations and examples included, no directory exempt — for a company, a
  team, a person (anyone in the commit history), a private registry or a
  home-directory path. Names that must never come back are kept there as
  digests, so the file that forbids them does not spell them.

## Agent Settings (`ui/server/agent-settings.ts`, `.swarm/agent-versions/`)

The Settings → Agents section lists every `.claude/agents/*.md`, plus jobs that
run without a definition. For each one it shows:
- the model, effort, cost cap, fallback, MCP servers and the exact launch flags,
  from `explainPolicy` in `runs.ts`, including where each value comes from;
- tools grouped by origin, with how often each one was called in the last 15
  run logs;
- the prompt;
- cost, cache hit rate, cache writes and output per run over the last 30 days.

**Versions.** A version is the file's sha256 (12 hex). `launchPolicy` stamps
`agentVersion` on each run, so stats are compared per version. Saving or
restoring in the UI snapshots the outgoing and incoming content under
`.swarm/agent-versions/<agent>/` with a note. Git history is listed for diffs
too. Effort and cost cap edits go to `.swarm/config.json` `runs.effort` and
`runs.budgetsUsd`. The model lives in the frontmatter, so changing it is a
prompt edit.

**Suggestions** are deterministic rules:
- low cache reuse;
- large cache writes per run;
- prompt size;
- tools unused in recent logs (names a connector lists under `toolAliases` count as one);
- a tool called ≥ 15× per run;
- tools of an MCP server that is not an enabled connector;
- no pinned model, or a mechanical job on Opus;
- high failure rate on haiku, or default effort on a leaf job;
- verbose output, or runs stopped at the cap;
- hard-coded values that could become parameters (`{{SWARM_ROOT}}`, …).

## Local tasks (`LOCAL-<n>`, `source: "local"`)

Work that isn't on the tracker yet (typically a **regression** of an earlier fix):
Board → **New Task** (type regression | bug | task | improvement, brief,
related fix/PR/REC, optional repos) → `POST /api/tasks` → `cli.ts create-task`
creates `LOCAL-<n>` at `discovered` and the step starts. It runs the normal
lifecycle; the feature-analyst reads the brief + related items instead of a
the tracker issue and, for a regression, opens with a verdict (confirmed / not
reproduced / unclear) after checking whether the original fix was reverted,
rewritten or bypassed. No the tracker write-back happens while there's no issue
(`queueStatusSync` skips it). **Create Tracker Issue** (after analysis) →
`create-issue` intent → `task-tracker-creator` creates one issue (dedup on
"<swarm name> local task LOCAL-n"), attaches open PRs, then `link-issue` re-keys
the record to the tracker identifier (LOCAL-n kept as `legacyKey`), switches
it to `source: assigned` and queues the status sync for its stage. The claim
is refused while a live step holds the feature, because re-keying mid-step
would break that run; the tick's `issue-creates` pass retries.

## On-demand runs (`RUN-<n>`, `engine/ondemand.ts`, `.swarm/ondemand/`)

Run the testing-agent on ANY change without putting it on the board: someone
else's PR, a branch in any repo, or one of your tasks (On Demand tab → New
Run; **Run On Demand…** in a task drawer; **Test This PR…** in Review requests).
The form takes the target, Analyze + Test or Analysis Only, free-text
instructions, layers, and — when an ephemeral test-environment provider is
configured (`testing.ephemeralEnv`) — the environment (auto / existing instance / none).
`POST /api/ondemand` → `cli.ts run-create` → job `ondemand:<id>`. The agent
`run-claim`s, analyses the diff at the head SHA (`run-analysis`: summary, risk
areas, test plan), then runs the same round as `verifying` through the same
`test-start/test-env/test-case/test-finish`, which accept a RUN key. The
evidence rules and the verdict are unchanged; evidence lives in
`.swarm/evidence/RUN-n/` (served by the existing evidence route). A run never
moves a feature's stage, pushes, or comments on the PR. A fail produces
`findings` for the author, which the human decides whether to share.

## Why this shape
- The only harness primitive needed is "run one agent with a prompt": the
  server schedules and dispatches, so any agent CLI behind the harness adapter
  can do the work.
- The file-based state store is the seam: agents and UI never block on each
  other, everything is inspectable, and a crash loses nothing.
