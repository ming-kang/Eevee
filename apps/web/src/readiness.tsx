import { useEffect, useSyncExternalStore } from "react";
import { api, useQuery } from "./api.ts";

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
  return data;
}
