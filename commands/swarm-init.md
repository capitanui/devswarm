---
description: First-time setup of the swarm — points at the control panel's setup wizard, or walks the same steps in the terminal.
---

# /swarm-init

Setup of {{swarmName}} is done in the control panel. On a fresh install the
panel opens a **setup wizard** in place of the empty board; it can be closed
and resumed at any time (Settings → Environment → "Resume setup").

1. Start the swarm: `npm start`, then open the address it prints.
2. Follow the wizard. Its steps, in order:
   1. **Harness** — the agent CLI is found on PATH; choose the default.
   2. **Tracker connector** — add the MCP connector that reaches the issue tracker.
   3. **Code-host connector** — add the MCP connector that reaches the code host.
   4. **Test** — connect to each, list its tools, confirm the capability map.
   5. **Project** — a repository: name, remote, local checkout, build/test/lint commands.
   6. **Statuses** — which tracker status (or transition) each stage moves an issue to.
   7. **Modules** — optional features, off unless switched on.

## The same steps in a terminal

Use this when the panel is not reachable (a headless machine), or to check
what is still missing. Run from the checkout (`{{swarmRoot}}`).

1. Print the checklist — it is the wizard's own status:
   ```bash
   npx tsx engine/cli.ts onboarding          # add --json for the raw status
   ```
2. For each step marked `[ ]`, set the value. Everything is written through
   the engine's validated writer; an invalid value is refused with the reason
   and nothing is written. Never write a secret into a config file: a
   connector refers to one as `${secret:NAME}` and the value is set in
   Settings → Connectors (or as a reference, `env:NAME` / `file:path`, in the
   local file).
   - **Project**:
     ```bash
     npx tsx engine/cli.ts repo-add --name <name> --path <dir> [--repo <owner/repo>] [--description "..."]
     ```
   - **Who you are** (kept in the local file, not the committable profile):
     ```bash
     npx tsx -e 'import {saveConfig} from "./engine/config.ts"; saveConfig((l)=>{ (l.identity??={}).codeHostLogin="<login>"; },{layer:"local"});'
     ```
   - **Tracker and status map** — ask the user for the team, the address of an
     issue page (with `{key}` where the key goes) and the status each stage
     moves an issue to. The stages are the ones of the configured workflow —
     list them with `npx tsx engine/cli.ts workflow` (`stages[].id`, plus the
     fixed `done` and `canceled`) and offer those, no others: an entry for an
     id the workflow does not have is never used. When the tracker is connected, offer its teams
     (`tracker.team.list`) and statuses (`tracker.status.list`) as choices.
     For a tracker that moves issues by workflow transition an entry is
     `{ "transition": "<name or id>", "status": "<status it ends in>" }`.
     ```bash
     npx tsx -e 'import {saveConfig} from "./engine/config.ts"; saveConfig((p)=>{ const t=(p.tracker??={}); t.provider="<provider>"; t.team="<team>"; t.issueUrlTemplate="<issue URL with {key}>"; t.statusMap={"<stage id>":"<status>","<another stage id>":"<status>",done:"<status>"}; });'
     ```
   - **Connectors** — a connector is an MCP server entry plus a capability
     map. Adding one that runs a local command means this machine executes
     that command, so it is confirmed in the panel (Settings → Connectors),
     which shows the exact command line first. To bring a whole setup from
     another machine, import its exported profile:
     ```bash
     npx tsx engine/cli.ts profile-import <file> --dry-run     # what would change, and which commands it would run
     npx tsx engine/cli.ts profile-import <file> [--confirm-stdio]
     ```
3. Check the result:
   ```bash
   npx tsx engine/cli.ts config-check        # the config is valid
   npx tsx engine/cli.ts render --check      # every agent definition renders; required capabilities are connected
   npx tsx engine/cli.ts onboarding          # nothing essential is missing
   ```
   Report any agent named in `workflow.stages` that has no definition and any
   required capability no connector provides. Do not invent definitions.

## Next

- Run a tick right away with `/swarm-tick` (or `npm run tick`).
- Answer questions with `/swarm-answer <KEY> <questionId> <answer>` and approve
  analysis gates with `/swarm-approve <KEY> [note]`.
- Start the swarm at login: `npm run autostart -- install`.
