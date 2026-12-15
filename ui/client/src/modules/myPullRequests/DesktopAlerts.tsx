import { useEffect, useRef, useState } from "react";
import type { PrNotification } from "./prTypes";
import { desktopPermission, notifMeta } from "./useReadyAlerts";
import { timeAgo } from "../../components/timeAgo";

const TIP =
  "PR alerts: ready to merge, checks failed, conflicts, changes requested, auto-update. Browser alerts need this tab open; the server also sends desktop notifications where the machine supports them (macOS, or Linux with notify-send), even when the browser is closed.";

/** 🔔 bell: desktop-notification permission + a popover of recent ready-to-merge alerts. */
export function DesktopAlerts({ notifications }: { notifications: PrNotification[] }) {
  const [perm, setPerm] = useState(desktopPermission);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const k = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", h);
    document.addEventListener("keydown", k);
    return () => {
      document.removeEventListener("mousedown", h);
      document.removeEventListener("keydown", k);
    };
  }, [open]);

  const enable = async () => {
    try {
      setPerm(await Notification.requestPermission());
    } catch {
      setPerm(desktopPermission());
    }
  };

  return (
    <div className="alerts" ref={ref}>
      <button className="btn btn-ghost alerts-bell" onClick={() => setOpen((o) => !o)} title={TIP} aria-expanded={open}>
        🔔 Desktop Alerts
        {perm === "granted" && <span className="alerts-state alerts-on">On</span>}
        {notifications.length > 0 && <span className="tab-count">{notifications.length}</span>}
      </button>
      {perm === "default" && (
        <button className="btn btn-primary btn-sm" onClick={enable} title={TIP}>
          Enable
        </button>
      )}
      {perm === "denied" && (
        <span className="faint" title={TIP}>
          Blocked in browser settings
        </span>
      )}
      {perm === "unsupported" && (
        <span className="faint" title={TIP}>
          Not supported here
        </span>
      )}
      {open && (
        <div className="ms-pop alerts-pop">
          <div className="alerts-head">
            <strong>Recent Alerts</strong>
            <span className="faint">{TIP}</span>
          </div>
          {notifications.length === 0 ? (
            <p className="empty">No alerts yet.</p>
          ) : (
            <ul className="alerts-list">
              {notifications.map((n) => (
                <li key={n.id} className={`alerts-${notifMeta(n.kind).tone}`}>
                  <span className="alerts-title" title={n.body}>
                    {notifMeta(n.kind).icon} {n.title}
                  </span>
                  <span className="faint">{timeAgo(n.at)}</span>
                  <a className="link" href={n.url} target="_blank" rel="noreferrer">
                    Open ↗
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
