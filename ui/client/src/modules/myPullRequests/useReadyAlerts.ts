import { useEffect, useRef } from "react";
import type { PrNotification } from "./prTypes";

export type NotifTone = "ok" | "info" | "warn" | "err" | "neutral";
export interface NotifMeta {
  icon: string;
  tone: NotifTone;
  /** Also raise a browser desktop notification (when permitted). */
  desktop: boolean;
}

/** Icon + toast tone per notification kind. */
const NOTIF_META: Record<PrNotification["kind"], NotifMeta> = {
  "ready-to-merge": { icon: "✅", tone: "ok", desktop: true },
  "auto-update": { icon: "⟳", tone: "info", desktop: false },
  "auto-update-paused": { icon: "⏸", tone: "warn", desktop: true },
  "checks-failed": { icon: "❌", tone: "err", desktop: true },
  conflicts: { icon: "⚠", tone: "warn", desktop: true },
  "changes-requested": { icon: "✋", tone: "warn", desktop: true },
};
const FALLBACK_META: NotifMeta = { icon: "🔔", tone: "neutral", desktop: false };

/** Meta for a kind, with a neutral fallback for kinds this client doesn't know yet. */
export function notifMeta(kind: string): NotifMeta {
  return (NOTIF_META as Record<string, NotifMeta>)[kind] ?? FALLBACK_META;
}

const SEEN_KEY = "swarm.seenNotifications.v1";
const MAX_SEEN = 300;

function loadSeen(): Set<string> | null {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    if (raw === null) return null; // never initialised in this browser
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return null;
  }
}

function saveSeen(seen: Set<string>): void {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify([...seen].slice(-MAX_SEEN)));
  } catch {
    /* storage unavailable */
  }
}

export function desktopPermission(): NotificationPermission | "unsupported" {
  return typeof window !== "undefined" && "Notification" in window ? Notification.permission : "unsupported";
}

/**
 * App-level: when a PR frame carries notification ids this browser hasn't
 * seen, show an in-app toast and (if granted) a desktop notification. The
 * very first load just marks everything as seen so history isn't replayed.
 */
export function useReadyAlerts(
  notifications: PrNotification[],
  ready: boolean,
  onAlert: (n: PrNotification) => void,
): void {
  const seen = useRef<Set<string> | null>(null);
  const initialised = useRef(false);

  useEffect(() => {
    if (!ready) return; // wait for the first real payload
    if (!initialised.current) {
      initialised.current = true;
      const stored = loadSeen();
      if (stored === null) {
        // First run in this browser: don't replay history.
        seen.current = new Set(notifications.map((n) => n.id));
        saveSeen(seen.current);
        return;
      }
      seen.current = stored;
    }
    const s = seen.current!;
    const fresh = notifications.filter((n) => !s.has(n.id));
    if (fresh.length === 0) return;
    // Oldest first so toasts stack in order.
    for (const n of [...fresh].reverse()) {
      s.add(n.id);
      onAlert(n);
      // auto-update is in-app only; ready-to-merge and paused also go to the desktop.
      if (notifMeta(n.kind).desktop && desktopPermission() === "granted") {
        try {
          const dn = new Notification(n.title, { body: n.body, tag: n.prId });
          dn.onclick = () => {
            window.open(n.url, "_blank", "noopener");
            dn.close();
          };
        } catch {
          /* some browsers only allow notifications from a service worker */
        }
      }
    }
    saveSeen(s);
  }, [notifications, ready, onAlert]);
}
