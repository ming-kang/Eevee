import { useEffect, useMemo, useSyncExternalStore } from "react";
import { api, useModelCatalog, useQuery } from "./api.ts";
import { readinessAttention } from "./readiness-core.ts";

let revision = 0;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function refreshReadiness() {
  revision++;
  for (const listener of listeners) listener();
}

export function useReadiness() {
  const current = useSyncExternalStore(subscribe, () => revision);
  const { data } = useQuery(api.ready, current);
  useEffect(() => {
    if (!data?.issues.some(({ code }) => code === "recovery_pending")) return;
    const timer = setTimeout(refreshReadiness, 1500);
    return () => clearTimeout(timer);
  }, [data]);
  const needsModel = data?.issues.some(
    ({ area }) => area === "router_model" || area === "worker_model",
  );
  const { data: available } = useModelCatalog(needsModel ? "available" : undefined);
  return useMemo(() => readinessAttention(data, available?.models), [data, available]);
}
