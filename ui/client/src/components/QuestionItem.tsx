import { useState } from "react";
import type { Question } from "../types";

interface Props {
  question: Question;
  disabled: boolean;
  onSend: (questionId: string, answer: string) => void;
}

export function QuestionItem({ question, disabled, onSend }: Props) {
  const [draft, setDraft] = useState(question.answer ?? "");
  const answered = Boolean(question.answer);
  // Foldable: unanswered questions open (need action), answered ones collapsed.
  const [open, setOpen] = useState(!answered);

  return (
    <div className={`qa ${answered ? "qa-answered" : ""}${open ? " is-open" : ""}`}>
      <button className="qa-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="qa-caret">{open ? "▾" : "▸"}</span>
        <span className="qa-text">{question.text}</span>
        <span className={`qa-status ${answered ? "qa-status-done" : "qa-status-pending"}`}>
          {answered ? "Answered" : "Needs Answer"}
        </span>
      </button>

      {open && (
        <div className="qa-body">
          {question.context && <p className="qa-context">{question.context}</p>}

          {answered ? (
            <div className="qa-answer">
              <span className="qa-answer-label">Your Answer</span>
              <p>{question.answer}</p>
            </div>
          ) : (
            <div className="qa-form">
              <textarea
                className="textarea"
                placeholder="Type your answer…"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={3}
              />
              <div className="qa-form-actions">
                <button
                  className="btn btn-primary"
                  disabled={disabled || draft.trim().length === 0}
                  onClick={() => onSend(question.id, draft.trim())}
                >
                  Send
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
