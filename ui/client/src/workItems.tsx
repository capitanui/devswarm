import { createContext, useContext } from "react";
import type { Feature, Intent } from "./types";

/**
 * The work items and what can be done to one, for a screen that is not the
 * board: a tab of an optional module that lists or opens work items (the
 * team backlog claims one, a pull-request list opens the one a pull request
 * belongs to). The shell provides it (App.tsx); a tab that does not use it
 * is not re-rendered when the work items change.
 */
export interface WorkItems {
  features: Feature[];
  /** Keys with a request in flight. */
  busyKeys: Set<string>;
  /** Open a work item's drawer. */
  open: (key: string) => void;
  /** Send an intent (claim, dismiss, trigger …) the way the board does. */
  intent: (intent: Intent) => void;
  /** Ask to close these work items (the shell shows the dialog). */
  requestClose: (keys: string[]) => void;
  /** Bumped after a bulk close, to clear a selection. */
  selectionReset: number;
}

const NONE: WorkItems = { features: [], busyKeys: new Set(), open: () => undefined, intent: () => undefined, requestClose: () => undefined, selectionReset: 0 };

export const WorkItemsContext = createContext<WorkItems>(NONE);

export function useWorkItems(): WorkItems {
  return useContext(WorkItemsContext);
}
