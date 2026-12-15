import { useAppConfig } from "../appConfig";
import type { Stage } from "../types";
import { stageKnown, stageText, stageTone } from "../work/workflow";

/** A stage as a badge: its label and colour come from the workflow (what kind of stage it is), not from its name. */
export function StageBadge({ stage }: { stage: Stage }) {
  const { lifecycle } = useAppConfig();
  const lost = !stageKnown(lifecycle, stage);
  return (
    <span className={`badge badge-${stageTone(lifecycle, stage) === "lost" ? "bad" : stageTone(lifecycle, stage)}`} title={lost ? `"${stage}" is not a stage of the current workflow — move the work item to one that is` : undefined}>
      {stageText(lifecycle, stage)}
      {lost ? " · not in the workflow" : ""}
    </span>
  );
}
