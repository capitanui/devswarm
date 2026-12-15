/** A work item's flow from the server, read again while one of its runs is going. */
import { useEffect, useState } from "react";
import { fetchFlow, type Flow } from "../runTypes";

export function useFlow(key: string | null): { flow: Flow | null; error: string | null } {
  const [flow, setFlow] = useState<Flow | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setFlow(null);
    setError(null);
    if (!key) return;
    let alive = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const f = await fetchFlow(key);
        if (!alive) return;
        setFlow(f);
        setError(null);
        t = setTimeout(tick, f.items.some((i) => i.type !== "event" && i.status === "running") ? 8000 : 30000);
      } catch (e) {
        if (!alive) return;
        setError((e as Error).message);
        t = setTimeout(tick, 15000);
      }
    };
    void tick();
    return () => {
      alive = false;
      if (t) clearTimeout(t);
    };
  }, [key]);
  return { flow, error };
}
