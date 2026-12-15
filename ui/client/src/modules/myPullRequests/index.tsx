import { useCallback, useEffect, useMemo } from "react";
import type { ClientModule, ModuleTabProps } from "../../moduleApi";
import { useWorkItems } from "../../workItems";
import { MyPrs } from "./MyPrs";
import { isReadyToMerge, needsAttention, type PrNotification } from "./prTypes";
import { usePrs } from "./usePrs";
import { notifMeta, useReadyAlerts } from "./useReadyAlerts";
import "../shared.css";
import "./prs.css";

/**
 * The My pull requests tab (module `myPullRequests`). Its data stays live
 * while the module is on: the navigation badge (pull requests that need
 * attention), the "ready to merge" dot, and the alerts — a toast and, where
 * permitted, a desktop notification — are raised on whatever screen is shown.
 */
function MyPrsTab({ active, host, setNav, refreshSignal, focusId, onFocusConsumed }: ModuleTabProps) {
  const prs = usePrs();
  const work = useWorkItems();
  const featureKeys = useMemo(() => new Set(work.features.map((f) => f.key)), [work.features]);
  const attention = useMemo(() => prs.snapshot.prs.filter(needsAttention).length, [prs.snapshot.prs]);
  const ready = useMemo(() => prs.snapshot.prs.filter(isReadyToMerge).length, [prs.snapshot.prs]);
  useEffect(
    () =>
      setNav({
        badges: [{ value: attention, tone: "attn", title: "pull requests needing attention" }],
        dot: ready > 0 ? { kind: "ready", title: `${ready} pull request${ready === 1 ? "" : "s"} ready to merge` } : undefined,
      }),
    [attention, ready, setNav],
  );
  const { alert } = host;
  const onAlert = useCallback(
    (n: PrNotification) => {
      const meta = notifMeta(n.kind);
      alert(`${meta.icon} ${n.title}`, meta.tone, { href: n.url, label: "Open" });
    },
    [alert],
  );
  useReadyAlerts(prs.notifications, prs.available === true, onAlert);
  const { refresh } = prs;
  useEffect(() => {
    if (refreshSignal > 0) refresh();
  }, [refreshSignal, refresh]);
  if (!active) return null;
  return <MyPrs prs={prs} featureKeys={featureKeys} onOpenFeature={work.open} onToast={host.toast} focusId={focusId} onFocusConsumed={onFocusConsumed} />;
}

const myPullRequestsModule: ClientModule = { tabs: { prs: MyPrsTab } };
export default myPullRequestsModule;
