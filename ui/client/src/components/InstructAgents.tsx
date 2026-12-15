import { useState } from "react";
import { Markdown } from "./Markdown";
import type { Directive } from "../types";

/**
 * "Instruct the agents" — give a free-form directive about this feature; an
 * agent carries it out (scoped to the feature) and reports what it did.
 * Unlike "Ask" (read-only), this TAKES ACTION (edit code, drop a repo, etc.).
 */
export function InstructAgents({
  directives,
  onInstruct,
}: {
  directives: Directive[];
  onInstruct: (instruction: string) => void;
}) {
  const [text, setText] = useState("");

  const submit = () => {
    const v = text.trim();
    if (!v) return;
    onInstruct(v);
    setText("");
  };

  const thread = [...directives].sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));

  return (
    <div className="ask">
      <div className="ask-box">
        <textarea
          className="ask-input"
          placeholder="Tell the agents to do something — e.g. “drop the change in the API repo, it isn't needed”"
          value={text}
          rows={2}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit();
          }}
        />
        <button className="btn btn-primary btn-sm" onClick={submit} disabled={!text.trim()}>
          Instruct
        </button>
      </div>

      {thread.length === 0 ? (
        <p className="empty">No instructions yet. The agent acts only within this feature.</p>
      ) : (
        <ul className="ask-thread">
          {thread.map((d) => (
            <li key={d.id} className="ask-item">
              <div className="ask-q">{d.instruction}</div>
              {d.status === "pending" ? (
                <div className="ask-pending">● Working on it…</div>
              ) : (
                <div className={`ask-a directive-${d.status}`}>
                  <span className="directive-label">{d.status === "done" ? "✓ done" : "✕ not done"}</span>
                  {d.result && <Markdown source={d.result} />}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
