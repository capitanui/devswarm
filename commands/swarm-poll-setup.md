---
description: Show or change how often the swarm server runs the lifecycle tick. (No cron job is needed any more — the server schedules the tick itself.)
---

# /swarm-poll-setup

The lifecycle tick is driven by the swarm server: while it is running
(`npm start`) it runs one tick every `schedules.tick.interval` and starts the
specialists itself. There is nothing to register — this command used to create
a cron job that fired `/swarm-tick` as an agent run, and that path is gone.

## Steps

1. Show the current cadence and concurrency:
   `npx tsx engine/cli.ts config schedules.tick.interval` (e.g. `15m`; `0` = off) and
   `npx tsx engine/cli.ts config runs.maxConcurrentSteps` (empty = the default, 3).
2. If the user wants another cadence, write it with the engine's config writer
   (the server re-arms its timers on the change, no restart):
   ```bash
   npx tsx -e 'import {saveConfig} from "./engine/config.ts"; saveConfig((p)=>{ ((p.schedules??={}).tick??={}).interval="<e.g. 10m>"; });'
   ```
   `"0"` switches the scheduled tick off; ticks then run only on demand
   (`/swarm-tick`, or `npm run tick`).
3. Check that the server is up and see the last tick: `npm run --silent tick -- --status`.
   If it is not running, tell the user to start it with `npm start`.

Do not create cron jobs or scheduled agents for the tick: two schedulers would
only run discovery twice.
