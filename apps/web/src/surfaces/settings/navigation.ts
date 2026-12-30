import type { RouteState } from "../../route.ts";

const sections = ["appearance", "models", "skills", "mcp", "maintenance", "project"] as const;
const generalTargets = ["language", "theme", "font-size", "proxy", "notifications"] as const;
export type GeneralTarget = (typeof generalTargets)[number];

export function settingsPage(route: Pick<RouteState, "projectId" | "section" | "entry" | "q">) {
  const visible = sections.filter((name) => name !== "project" || route.projectId);
  const section = visible.find((name) => name === route.section) ?? "appearance";
  const target =
    route.section === "appearance" ? generalTargets.find((name) => name === route.q) : undefined;
  const key = `settings:${route.projectId ?? "global"}:${section}`;
  const anchored =
    !!target ||
    (section === "models" && route.entry === "providers") ||
    (section === "project" && route.entry === "usage");
  return { visible, section, key, anchored, target };
}
