/**
 * The demo pack: one optional module, "greeting".
 *
 * This file is the pack's declaration (engine/modules.ts → PackDefinition).
 * It is loaded together with the config, so it holds data only and imports
 * nothing but types. The code the declaration points at is next to it:
 *
 *   agents/greeter.md          the module's agent (started from the tab)
 *   agents/greeting-reviewer.md  an agent for a lifecycle stage of your own (see the README)
 *   engine/greeting.ts         its logic (pure), engine/greeting-store.ts its state
 *   engine/greeting-cli.ts     the CLI the agent writes its result with
 *   server/greeting.ts         its routes
 *   client/index.tsx           its tab
 *   tests/greeting.test.ts     its test
 *
 * The pack ships with the swarm and is found like any pack under packs/; it
 * does nothing until it is enabled (Settings → Modules). To start a pack of
 * your own from it: `npx tsx engine/cli.ts pack new <name>` (docs/PACKS.md).
 */
import type { PackDefinition } from "../../engine/modules.js";

const pack: PackDefinition = {
  // The directory name under packs/.
  name: "hello-world",
  modules: [
    {
      // Config switch: modules.greeting.enabled. Unique among the installed modules.
      id: "greeting",
      title: "Greeting",
      description: "Says hello to a name from the config, and lets an agent add a line of its own.",
      // The module's settings live at `greeting` in the config and are validated by this fragment.
      config: {
        path: "greeting",
        schema: {
          t: "object",
          fields: {
            name: { t: "string" },
            shout: { t: "boolean" },
          },
        },
      },
      // Rendered, and launchable, only while the module is on. The second one works a lifecycle stage: it is
      // rendered once the workflow gives it one (a stage with "agent": "greeting-reviewer" in workflow.stages).
      agents: ["greeter", "greeting-reviewer"],
      clis: { greeting: "packs/hello-world/engine/greeting-cli.ts" },
      // Loaded by the server only while the module is on; exports `serverModule`.
      server: "packs/hello-world/server/greeting.ts",
      tabs: [
        {
          id: "greeting",
          label: "Greeting",
          hint: "A hello from the example pack",
          group: "insights",
          // 16×16 line icon: a speech bubble.
          icon: ["M2.75 3.75h10.5v7h-6l-3 2.5v-2.5h-1.5z"],
        },
      ],
      // What its runs are called in the Runs view, and what one may cost.
      runs: { actions: { greeter: "Write Greeting" }, budgetsUsd: { greeter: 1 } },
    },
  ],
};

export default pack;
