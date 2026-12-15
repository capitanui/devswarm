/**
 * The outcomes of an inbox item as buttons, with the field for the answer or
 * the note: the same control in the inbox and on the step that stands for
 * the request in a run's graph, so a gate can be decided where it is seen.
 *
 * `InboxContext` hands the items and what an outcome does to screens that
 * are not the inbox (the run page's inspector) without passing them through
 * every layer in between; outside a provider there are no actions and such a
 * screen links to the inbox instead.
 */
import { createContext, useContext, useState } from "react";
import { Link } from "../shell/Link";
import { actionReady, type InboxAction, type InboxItem } from "./inboxModel";

export type InboxAct = (item: InboxItem, action: InboxAction, text: string) => void;

export interface InboxActions {
  items: readonly InboxItem[];
  /** Ids of the items an action is being sent for. */
  busy: ReadonlySet<string>;
  onAct: InboxAct;
}

export const InboxContext = createContext<InboxActions | null>(null);

/** The items and actions of the inbox, where a provider is above; null otherwise. */
export function useInboxActions(): InboxActions | null {
  return useContext(InboxContext);
}

export function ItemActions({ item, busy, onAct, skip }: { item: InboxItem; busy: boolean; onAct: InboxAct; /** Ids of actions not to offer here. */ skip?: readonly string[] }) {
  const [text, setText] = useState("");
  const actions = skip ? item.actions.filter((a) => !skip.includes(a.id)) : item.actions;
  const input = actions.find((a) => a.input === "answer") ? "answer" : actions.some((a) => a.input === "note") ? "note" : null;
  const fieldId = `inbox-text-${item.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  return (
    <>
      {input && (
        <div className="ib-field">
          <label htmlFor={fieldId}>{input === "answer" ? "Your answer" : "Note (optional)"}</label>
          <textarea id={fieldId} className="input ib-text" rows={input === "answer" ? 5 : 2} value={text} onChange={(e) => setText(e.target.value)} placeholder={input === "answer" ? "Write the answer the agent needs to go on" : "Why — kept with the decision"} />
        </div>
      )}
      <div className="ib-actions" role="group" aria-label="Outcomes">
        {actions.map((a) =>
          a.to && !a.intent && !a.recover ? (
            <Link key={a.id} to={a.to} className={`btn btn-sm${a.tone === "primary" ? " btn-primary" : " btn-ghost"}`}>
              {a.label}
            </Link>
          ) : (
            <button key={a.id} type="button" className={`btn btn-sm${a.tone === "primary" ? " btn-primary" : a.tone === "danger" ? " btn-ghost btn-danger" : a.tone === "warn" ? " btn-ghost btn-warn" : " btn-ghost"}`} disabled={busy || !actionReady(a, text)} title={!actionReady(a, text) ? "Write the answer first" : undefined} onClick={() => onAct(item, a, text)}>
              {busy ? "Sending…" : a.label}
            </button>
          ),
        )}
      </div>
    </>
  );
}
