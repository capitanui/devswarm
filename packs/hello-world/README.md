# hello-world — the demo pack

The smallest pack that has one of everything: a module with a config block,
an agent, an engine CLI, a server route, a client tab and a test. Read it
together with `docs/PACKS.md` ("Build your first module"), which walks
through these files.

It ships with the swarm, in the packs folder, where every pack is found by
itself — there is nothing to install — and it does nothing until you enable
it:

```bash
npx tsx engine/cli.ts pack list     # hello-world  [available, not enabled — shipped with the swarm]  …
npm start
```

Then **Settings → Modules**: enable the pack `hello-world` and switch
**Greeting** on, restart, and the **Greeting** tab is in the navigation. The
same in the config file (`.swarm/config.json`):

```json
{
  "version": 6,
  "packs": ["hello-world"],
  "modules": { "greeting": { "enabled": true } },
  "greeting": { "name": "Ada", "shout": false }
}
```

| File | What it is |
|---|---|
| `pack.ts` | The declaration: the module, its config schema, agent, CLI, server entry and tab. |
| `pack.json` | The pack's description (and, in a real pack, what it adds to core agents). `"template": true`: this is the pack `pack new` copies. |
| `agents/greeter.md` | The module's agent: frontmatter, then the prompt. |
| `agents/greeting-reviewer.md` | An agent for a lifecycle stage of your own (below). |
| `engine/greeting.ts` | The logic, pure. `engine/greeting-store.ts`: settings and the one state file. `engine/greeting-cli.ts`: how the agent saves its result. |
| `server/greeting.ts` | `serverModule`: `GET /api/greeting`, `POST /api/greeting/ask` (starts the agent). |
| `client/index.tsx`, `client/GreetingTab.tsx`, `client/greeting.css` | The tab. |
| `tests/greeting.test.ts` | Run by `npm test` (`npm run test:packs`). |

## Start your own pack from it

```bash
npx tsx engine/cli.ts pack new acme-reports
```

copies this directory to `packs/acme-reports` and renames the pack, the
module (`acmeReports`, with its config block, tab, routes and files), its
title (`Acme Reports`) and the agents (`acme-reports-greeter`,
`acme-reports-reviewer`) consistently, so that the copy compiles, passes its
test and can be enabled beside this one. `docs/PACKS.md` ("Make it yours")
has the table of what is derived from the name.

## A lifecycle stage of your own

The lifecycle is data (`workflow.stages` in the config, Settings → Workflow),
and a stage can be worked by an agent a pack brings. The pack ships one,
`greeting-reviewer`; the stage itself is the installation's to add. With the
module on, open **Settings → Workflow**, choose **Add After** on
*Implementing*, name the stage and pick `greeting-reviewer` as its agent — or
write it in the config, here on the standard template between the
implementation and the internal review:

```json
{
  "workflow": {
    "stages": [
      { "id": "discovered", "label": "Discovered", "kind": "agent", "agent": "feature-analyst", "next": "analyzing" },
      { "id": "analyzing", "label": "Analyzing", "kind": "agent", "agent": "feature-analyst", "next": "awaiting_approval", "recoverable": true, "status": "In Progress" },
      { "id": "awaiting_answers", "label": "Awaiting answers", "kind": "question", "back": "analyzing" },
      { "id": "awaiting_approval", "label": "Awaiting approval", "kind": "gate", "next": "implementing", "back": "analyzing" },
      { "id": "implementing", "label": "Implementing", "kind": "agent", "agent": "feature-implementer", "next": "greeting_review", "recoverable": true, "status": "In Progress" },
      { "id": "greeting_review", "label": "Greeting review", "kind": "agent", "agent": "greeting-reviewer", "next": "review", "back": "implementing", "retries": 2 },
      { "id": "review", "label": "Code review", "kind": "agent", "agent": "code-reviewer", "next": "in_review", "back": "implementing", "onMissing": "skip" },
      { "id": "in_review", "label": "PR review", "kind": "agent", "agent": "pr-manager", "next": "done", "back": "implementing", "until": "pr-merged", "status": "In Review" }
    ]
  }
}
```

That is all: the agent file and the stage entry. The agent's prompt names no
stage — `{{workflowRole}}`, `{{nextStage}}` and `{{backStage}}` are filled in
from the definition when it is rendered — so the same file works wherever the
installation puts the stage. Without a stage the agent is not rendered and
never started. `npx tsx engine/cli.ts workflow --check` prints the lifecycle
in effect and what is wrong with it, if anything.

The files here are compiled and tested where they are, with the core
(`npm run typecheck`, `npm test`); the core itself does not need them
(`tests/no-pack-build.test.ts` builds and tests it with this folder gone).
