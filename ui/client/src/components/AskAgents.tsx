import { useState } from "react";
import { Markdown } from "./Markdown";
import type { Inquiry } from "../types";

/**
 * "Ask the agents" — post an implementation question about this feature; an
 * agent researches the code and answers it (shown in the thread below). Does
 * not affect the feature's lifecycle stage.
 */
export function AskAgents({
  inquiries,
  onAsk,
  onRetry,
  placeholder = "Ask about the implementation — e.g. “does this add any new table / schema migration?”",
  emptyText = "No questions yet. Answers are researched from the actual code.",
}: {
  inquiries: Inquiry[];
  onAsk: (question: string) => void;
  onRetry?: (id: string) => void;
  placeholder?: string;
  emptyText?: string;
}) {
  const [text, setText] = useState("");

  const submit = () => {
    const q = text.trim();
    if (!q) return;
    onAsk(q);
    setText("");
  };

  // Newest first.
  const thread = [...inquiries].sort((a, b) => b.askedAt.localeCompare(a.askedAt));

  return (
    <div className="ask">
      <div className="ask-box">
        <textarea
          className="ask-input"
          placeholder={placeholder}
          value={text}
          rows={2}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit();
          }}
        />
        <button className="btn btn-primary btn-sm" onClick={submit} disabled={!text.trim()}>
          Ask
        </button>
      </div>

      {thread.length === 0 ? (
        <p className="empty">{emptyText}</p>
      ) : (
        <ul className="ask-thread">
          {thread.map((q) => (
            <li key={q.id} className="ask-item">
              <div className="ask-q">{q.question}</div>
              {q.status === "answered" && q.answer ? (
                <div className="ask-a">
                  <Markdown source={q.answer} />
                </div>
              ) : q.status === "failed" ? (
                <div className="ask-pending ask-failed">
                  ✕ {q.error ?? "No answer."}{" "}
                  {onRetry && (
                    <button className="link-btn" onClick={() => onRetry(q.id)}>
                      Ask Again
                    </button>
                  )}
                </div>
              ) : (
                <div className="ask-pending">● Researching the code…</div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
