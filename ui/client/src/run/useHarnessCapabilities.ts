/** The capability flags of each harness (GET /api/harnesses), read once: what the run page may offer depends on them. */
import { useEffect, useState } from "react";

export type HarnessCapabilityMap = Record<string, Record<string, boolean>>;

let cached: HarnessCapabilityMap | null = null;
let loading: Promise<HarnessCapabilityMap> | null = null;

async function load(): Promise<HarnessCapabilityMap> {
  const res = await fetch("/api/harnesses");
  if (!res.ok) throw new Error(String(res.status));
  const body = (await res.json()) as { default?: string; harnesses?: { id: string; capabilities?: Record<string, boolean> }[] };
  const out: HarnessCapabilityMap = {};
  for (const h of body.harnesses ?? []) out[h.id] = h.capabilities ?? {};
  // A run record without a harness is one of the default harness.
  if (body.default && out[body.default]) out[""] = out[body.default];
  return out;
}

/** By harness id ("" = the default harness); empty until read, and then nothing that needs a capability is offered. */
export function useHarnessCapabilities(): HarnessCapabilityMap {
  const [caps, setCaps] = useState<HarnessCapabilityMap>(cached ?? {});
  useEffect(() => {
    if (cached) return;
    let alive = true;
    loading ??= load();
    loading
      .then((c) => {
        cached = c;
        if (alive) setCaps(c);
      })
      .catch(() => {
        loading = null;
      });
    return () => {
      alive = false;
    };
  }, []);
  return caps;
}
