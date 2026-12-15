import { useEffect, useMemo } from "react";
import type { ClientModule, ModuleTabProps } from "../../moduleApi";
import { useWorkItems } from "../../workItems";
import { CandidateActions } from "./CandidateActions";
import { TeamPool } from "./TeamPool";
import "../shared.css";
import "./teamPool.css";

/**
 * The Team backlog tab (module `teamPool`): the issues of the team's backlog
 * that discovery brought in as candidates, to claim into the lifecycle. The
 * candidates are work items, so the tab reads them from the shell's work
 * items; its count stays live while the module is on.
 */
function TeamPoolTab({ active, host, setNav }: ModuleTabProps) {
  const work = useWorkItems();
  const count = useMemo(() => work.features.filter((f) => f.stage === "candidate" && !f.dismissed).length, [work.features]);
  useEffect(() => setNav({ badges: [{ value: count, title: "issues in the team backlog you can claim" }] }), [count, setNav]);
  if (!active) return null;
  return (
    <TeamPool
      features={work.features}
      busyKeys={work.busyKeys}
      onOpen={work.open}
      onIntent={work.intent}
      onRequestClose={work.requestClose}
      onToast={host.toast}
      selectionReset={work.selectionReset}
    />
  );
}

const teamPoolModule: ClientModule = { tabs: { pool: TeamPoolTab }, workItemActions: CandidateActions };
export default teamPoolModule;
