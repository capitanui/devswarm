import { useEffect, useRef } from "react";
import { agentDisplayName, type LogEntry } from "../types";

function time(ts: string): string {
  try {
    return new Date(ts).toLocaleTimeString();
  } catch {
    return ts;
  }
}

export function LogStream({ logs }: { logs: LogEntry[] }) {
  const ref = useRef<HTMLDivElement>(null);

  // Auto-stick to the bottom when new lines arrive (if already near bottom).
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom) el.scrollTop = el.scrollHeight;
  }, [logs.length]);

  if (logs.length === 0) return <p className="empty">No log output yet.</p>;

  return (
    <div className="logstream" ref={ref}>
      {logs.map((l, i) => (
        <div className={`logline log-${l.level}`} key={i}>
          <span className="log-ts">{time(l.ts)}</span>
          <span className="log-agent">{agentDisplayName(l.agent)}</span>
          <span className="log-msg">{l.msg}</span>
        </div>
      ))}
    </div>
  );
}
