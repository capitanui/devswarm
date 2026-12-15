/**
 * Reconciling a connector's capability map with the tools its server lists:
 * the engine's pure module, shared with the server so the editor shows the
 * same matches the connection test reports and can redo them as the map is
 * edited.
 */
export {
  applySuggestions,
  interchangeable,
  reconcileTools,
  replaceTool,
  toolStatus,
  type ToolProvenance,
  type ToolReconciliation,
  type ToolStatus,
} from "../../../../engine/tool-match.ts";

/** Applying a preset's suggested tracker settings without undoing what is already set up. */
export { planTrackerSettings, settingText, type TrackerSettingsPlan } from "../../../../engine/tracker-preset.ts";
