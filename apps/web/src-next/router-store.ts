import { useSyncExternalStore } from "react";
import {
  formatHash,
  type ProjectRoute,
  parseHash,
  type RouteState,
  type RouteTarget,
} from "./route.ts";

const listeners = new Set<() => void>();
let previous: string | undefined;
let current: RouteState = { view: "projects" };

export function getRoute() {
  const hash = globalThis.location?.hash ?? "";
  if (hash !== previous) {
    previous = hash;
    current = parseHash(hash);
  }
  return current;
}

function notify() {
  for (const listener of listeners) listener();
}

export function subscribeRoute(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener("hashchange", notify);
    window.addEventListener("popstate", notify);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener("hashchange", notify);
      window.removeEventListener("popstate", notify);
    }
  };
}

export function navigate(target: RouteTarget | string, options?: { replace?: boolean }) {
  const hash = formatHash(typeof target === "string" ? parseHash(target) : target);
  if (hash === location.hash) return;
  if (options?.replace) history.replaceState(null, "", hash);
  else history.pushState(null, "", hash);
  notify();
}

export function useRoute() {
  return useSyncExternalStore(subscribeRoute, getRoute);
}

export function useRouteParam<K extends keyof RouteState>(key: K) {
  return useSyncExternalStore(subscribeRoute, () => getRoute()[key]);
}

export function useProjectRoute(): ProjectRoute {
  const route = useRoute();
  if (!route.projectId) throw new Error("Expected a project route");
  return route;
}
