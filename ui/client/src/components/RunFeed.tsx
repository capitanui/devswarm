import { useEffect, useRef } from "react";
import type { RunEvent } from "../types";

/** Icon/label per event kind for the activity feed. */
const KIND_META: Record<RunEvent["kind"], { icon: string; cls: string }> = {
  system: { icon: "○", cls: "run-system" },
  text: { icon: "💬", cls: "run-text" },
  tool: { icon: "🔧", cls: "run-tool" },
  result: { icon: "↳", cls: "run-result" },
  final: { icon: "✓", cls: "run-final" },
  error: { icon: "✕", cls: "run-error" },
};

/**
 * Presentational headless-run feed (stream-json events). Sticks to the bottom
 * as events arrive unless the user has scrolled up. Shared by the feature
 * drawer's RunActivity and the PR drawer's action activity.
 */
export function RunFeed({ events, loaded, emptyText }: { events: RunEvent[]; loaded: boolean; emptyText: string }) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  useEffect(() => {
    const el = bodyRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [events]);

  const onScroll = () => {
    const el = bodyRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  return (
    <div className="run-feed" ref={bodyRef} onScroll={onScroll}>
      {events.length === 0 ? (
        <p className="empty">{loaded ? emptyText : "Loading…"}</p>
      ) : (
        events.map((e, i) => {
          const m = KIND_META[e.kind] ?? KIND_META.system;
          return (
            <div className={`run-line ${m.cls}`} key={i}>
              <span className="run-icon">{m.icon}</span>
              <span className="run-msg">{e.text}</span>
            </div>
          );
        })
      )}
    </div>
  );
}
