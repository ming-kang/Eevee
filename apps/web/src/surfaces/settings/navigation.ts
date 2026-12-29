import type { RouteState } from "../../route.ts";

const sections = [
  "appearance",
  "models",
  "skills",
  "mcp",
  "project",
  "usage",
  "maintenance",
] as const;
const generalTargets = [
  "language",
  "theme",
  "font",
  "font-size",
  "proxy",
  "notifications",
] as const;
export type GeneralTarget = (typeof generalTargets)[number];

export function settingsPage(route: Pick<RouteState, "projectId" | "section" | "q">) {
  const visible = sections.filter((name) => name !== "project" || route.projectId);
  const section =
    route.section === "providers"
      ? "providers"
      : (visible.find((name) => name === route.section) ?? "appearance");
  const tab = section === "providers" ? "models" : section;
  const target =
    route.section === "appearance" ? generalTargets.find((name) => name === route.q) : undefined;
  const key = `settings:${route.projectId ?? "global"}:${section}`;
  const scrollKey = section === "providers" ? `${key}:${route.q ?? "list"}` : key;
  return { visible, section, tab, key, scrollKey, target };
}
