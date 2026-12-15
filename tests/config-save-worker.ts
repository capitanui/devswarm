/**
 * Child process for tests/config.test.ts: makes `count` saves to the config
 * under `root`, each adding one key, so the parent can check that saves from
 * several processes at once lose nothing.
 *
 *   tsx tests/config-save-worker.ts <root> <worker id> <count>
 */
import { saveConfig } from "../engine/config.ts";

const [root, id, count] = process.argv.slice(2);
for (let i = 0; i < Number(count); i++) {
  saveConfig(
    (layer) => {
      const runs = (layer.runs ??= {});
      (runs.budgetsUsd ??= {})[`${id}-${i}`] = i;
    },
    { root },
  );
}
