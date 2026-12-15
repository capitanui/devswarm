```bash
echo '<json-array>' | npx tsx engine/cli.ts reconcile --prune-pool
```
For a large array, write it to a temp file under `.swarm/tmp/` and pipe it in. New assigned issues land at `{{entryStage}}`, the first stage of the workflow, new backlog issues at `candidate`; a candidate now assigned to the user is promoted to `{{entryStage}}`; candidates that left the backlog are pruned. Existing features keep their stage (only tracker metadata refreshes). Local tasks (`LOCAL-<n>`) are never in the tracker — the engine leaves them alone.

**If the tracker is unavailable** (tool missing or unauthorized), say so and STOP without reconciling — never reconcile an empty array with `--prune-pool` (that would wipe the backlog candidates).
