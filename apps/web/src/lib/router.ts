import type { ProjectId, TicketId } from "@eevee/protocol";
import { useCallback, useEffect, useState } from "react";

export type SettingsSection =
  | "general"
  | "memory"
  | "providers"
  | "models"
  | "mcp"
  | "skills"
  | "prompts"
  | "config"
  | "system";

export type ProjectSection =
  | { readonly kind: "router" }
  | { readonly kind: "inbox" }
  | { readonly kind: "ticket"; readonly ticketId: TicketId }
  | { readonly kind: "memory" }
  | { readonly kind: "usage" };

export type Route =
  | { readonly name: "root" }
  | {
      readonly name: "project";
      readonly projectId: ProjectId;
      readonly section: ProjectSection;
    }
  | { readonly name: "settings"; readonly section: SettingsSection };

const SETTINGS_SECTIONS: ReadonlySet<string> = new Set<SettingsSection>([
  "general",
  "memory",
  "providers",
  "models",
  "mcp",
  "skills",
  "prompts",
  "config",
  "system",
]);

const TICKET_ID_RE = /^ticket-[a-z0-9]{6}$/;

export const LAST_PROJECT_STORAGE_KEY = "eevee.lastProjectId";

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseRoute(pathname: string, hash?: string): Route {
  const raw = hash?.startsWith("#/") ? hash.slice(1) : pathname;
  const clean = raw.replace(/[?#].*$/, "");
  const parts = clean.split("/").filter(Boolean).map(safeDecode);

  if (parts.length === 0) return { name: "root" };

  if (parts[0] === "settings") {
    const rawSection = parts[1] ?? "general";
    const section: SettingsSection = SETTINGS_SECTIONS.has(rawSection)
      ? (rawSection as SettingsSection)
      : "general";
    return { name: "settings", section };
  }

  if (parts[0] === "projects" && parts[1]) {
    const projectId = parts[1] as ProjectId;
    const sub = parts[2];
    if (!sub || sub === "router") {
      return { name: "project", projectId, section: { kind: "router" } };
    }
    if (sub === "inbox") {
      return { name: "project", projectId, section: { kind: "inbox" } };
    }
    if (sub === "memory") {
      return { name: "project", projectId, section: { kind: "memory" } };
    }
    if (sub === "usage") {
      return { name: "project", projectId, section: { kind: "usage" } };
    }
    if (sub === "tickets" && parts[3] && TICKET_ID_RE.test(parts[3])) {
      return {
        name: "project",
        projectId,
        section: { kind: "ticket", ticketId: parts[3] as TicketId },
      };
    }
    return { name: "project", projectId, section: { kind: "router" } };
  }

  return { name: "root" };
}

export function routeToPath(route: Route): string {
  if (route.name === "root") return "/";
  if (route.name === "settings") return `/settings/${route.section}`;
  const base = `/projects/${encodeURIComponent(route.projectId)}`;
  switch (route.section.kind) {
    case "router":
      return `${base}/router`;
    case "inbox":
      return `${base}/inbox`;
    case "ticket":
      return `${base}/tickets/${encodeURIComponent(route.section.ticketId)}`;
    case "memory":
      return `${base}/memory`;
    case "usage":
      return `${base}/usage`;
  }
}

export function readLastProjectId(storage?: Pick<Storage, "getItem">): ProjectId | undefined {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  try {
    const raw = store?.getItem(LAST_PROJECT_STORAGE_KEY)?.trim();
    return raw ? (raw as ProjectId) : undefined;
  } catch {
    return undefined;
  }
}

export function writeLastProjectId(
  projectId: ProjectId | undefined,
  storage?: Pick<Storage, "setItem" | "removeItem">,
): void {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  try {
    if (projectId) store?.setItem(LAST_PROJECT_STORAGE_KEY, projectId);
    else store?.removeItem(LAST_PROJECT_STORAGE_KEY);
  } catch {}
}

export function resolveFallbackProjectId(
  projects: readonly { readonly id: ProjectId }[],
  lastProjectId: ProjectId | undefined,
): ProjectId | undefined {
  if (projects.length === 0) return undefined;
  if (lastProjectId && projects.some((p) => p.id === lastProjectId)) {
    return lastProjectId;
  }
  return projects[0]?.id;
}

export function useRoute() {
  const [route, setRoute] = useState<Route>(() =>
    typeof window !== "undefined"
      ? parseRoute(window.location.pathname, window.location.hash)
      : { name: "root" },
  );

  useEffect(() => {
    const onPop = () => {
      setRoute(parseRoute(window.location.pathname, window.location.hash));
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("hashchange", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("hashchange", onPop);
    };
  }, []);

  const navigate = useCallback((next: Route, replace = false) => {
    const path = routeToPath(next);
    if (window.location.pathname !== path || window.location.hash.startsWith("#/")) {
      if (replace) window.history.replaceState(null, "", path);
      else window.history.pushState(null, "", path);
    }
    setRoute(next);
  }, []);

  return { route, navigate };
}
