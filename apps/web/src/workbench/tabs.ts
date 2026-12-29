import type { ProjectId } from "@eevee/protocol";
import { formatHash, type ProjectRoute, parseHash } from "../route.ts";
import type { Labels } from "./labels.ts";
import { forget, recall, remember } from "./storage.ts";

export type Tab = { id: string; route: ProjectRoute; title?: string };
type Tabs = { open: Tab[]; recent: string[]; closed: Tab[] };
export type WorkspaceRoot = { key: string; path: string };
const histories = new Map<ProjectId, TabHistory>();
const maxClosed = 20;
const storageKey = (id: ProjectId) => `eevee:workbench:${id}`;

export function tabId(route: ProjectRoute) {
  if (route.view === "ticket") return route.ticketId;
  if (route.view === "file") return `file:${route.ws ?? ""}/${route.path ?? ""}`;
  return route.view;
}

export function tabTitle({ route, title }: Tab, t: Labels) {
  if (route.view === "ticket") return `#${route.ticketId.slice(2)} ${title || t.ticket}`;
  if (route.view === "file" && route.path) return route.path.split(/[/\\]/).at(-1) || route.path;
  return t[route.view];
}

function page(route: ProjectRoute): ProjectRoute {
  const { panel, questionId, ...rest } = route;
  if (panel === "chat" || route.view === "board") delete rest.entry;
  return rest;
}

function restore(projectId: ProjectId, raw?: string): Tabs {
  const board: Tab = { id: "board", route: { projectId, view: "board" } };
  const fresh = { open: [board], recent: [board.id], closed: [] };
  if (!raw) return fresh;
  try {
    const saved = JSON.parse(raw);
    const ids = new Set<string>();
    function readTabs(values: unknown[]): Tab[] {
      return values.flatMap((value) => {
        if (!Array.isArray(value) || typeof value[0] !== "string") return [];
        const route = parseHash(value[0]);
        if (route.projectId !== projectId) return [];
        const id = tabId(route);
        if (ids.has(id)) return [];
        ids.add(id);
        return [
          { id, route: page(route), title: typeof value[1] === "string" ? value[1] : undefined },
        ];
      });
    }
    const open = readTabs(saved.open);
    if (open[0]?.id !== board.id) return fresh;
    const recent = Array.from(new Set<string>(saved.recent)).filter((id) => ids.has(id));
    return { open, recent, closed: readTabs(saved.closed).slice(0, maxClosed) };
  } catch {
    return fresh;
  }
}

export class TabHistory {
  #projectId: ProjectId;
  #tabs: Tabs;
  #listeners = new Set<() => void>();
  constructor(projectId: ProjectId) {
    this.#projectId = projectId;
    this.#tabs = restore(projectId, recall(storageKey(projectId)));
  }
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  snapshot = () => this.#tabs;
  latest() {
    const { open, recent } = this.#tabs;
    return (
      open.find((tab) => tab.id === recent[0])?.route ?? {
        view: "board" as const,
        projectId: this.#projectId,
      }
    );
  }
  #update(tabs: Tabs) {
    this.#tabs = tabs;
    const encode = (tab: Tab) => [formatHash(tab.route), tab.title];
    remember(
      storageKey(this.#projectId),
      JSON.stringify({
        open: tabs.open.map(encode),
        recent: tabs.recent,
        closed: tabs.closed.map(encode),
      }),
    );
    for (const listener of this.#listeners) listener();
  }
  visit(target: ProjectRoute, title?: string) {
    if (target.projectId !== this.#projectId) return;
    const route = page(target);
    const id = tabId(route);
    const { open, recent, closed } = this.#tabs;
    const previous = open.find((tab) => tab.id === id);
    const old = previous ?? closed.find((tab) => tab.id === id);
    const next = { id, route, title: title || old?.title };
    if (
      previous &&
      recent[0] === id &&
      previous.title === next.title &&
      formatHash(previous.route) === formatHash(route)
    )
      return;
    const pending =
      route.view === "file" && route.ws ? tabId({ ...route, ws: undefined }) : undefined;
    const items = open.filter((tab) => tab.id !== pending);
    this.#update({
      open: previous ? items.map((tab) => (tab === previous ? next : tab)) : [...items, next],
      recent: [id, ...recent.filter((key) => key !== id && key !== pending)],
      closed: closed.filter((tab) => tab.id !== id),
    });
  }
  close(id: string) {
    const { open, recent, closed } = this.#tabs;
    const tab = open.find((tab) => tab.id === id);
    if (!tab || id === "board") return;
    this.#update({
      open: open.filter((item) => item !== tab),
      recent: recent.filter((key) => key !== id),
      closed: [tab, ...closed].slice(0, maxClosed),
    });
  }
}

export function forgetTabs(projectId: ProjectId) {
  histories.delete(projectId);
  forget(storageKey(projectId));
}

export function historyFor(projectId: ProjectId) {
  let tabs = histories.get(projectId);
  if (!tabs) {
    tabs = new TabHistory(projectId);
    histories.set(projectId, tabs);
  }
  return tabs;
}

const tabFallbackWidth = 136;
const tabMaxWidth = 240;

function pathSegments(path: string) {
  return path.split(/[\\/]/).filter(Boolean);
}

function dirParts(path: string) {
  return pathSegments(path).slice(0, -1);
}

function suffixTails(segments: readonly string[]) {
  return segments.map((_, index) => segments.slice(index).join("/")).reverse();
}

function shortestUniqueSuffixes(ladders: readonly (readonly string[])[]) {
  const indices = ladders.map(() => 0);
  for (;;) {
    const labels = ladders.map((ladder, i) => ladder[Math.min(indices[i] ?? 0, ladder.length - 1)]);
    const counts = new Map<string | undefined, number>();
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
    let advanced = false;
    ladders.forEach((ladder, i) => {
      const index = indices[i] ?? 0;
      if ((counts.get(labels[i]) ?? 0) > 1 && index < ladder.length - 1) {
        indices[i] = index + 1;
        advanced = true;
      }
    });
    if (!advanced) return ladders.map((ladder, i) => ladder[indices[i] ?? 0]);
  }
}

function rootLabels(roots?: readonly WorkspaceRoot[]) {
  const result = new Map<string, string>();
  if (!roots?.length) return result;
  const tails = shortestUniqueSuffixes(roots.map((root) => suffixTails(pathSegments(root.path))));
  roots.forEach((root, index) => {
    const label = tails[index] ?? root.path;
    result.set(root.key, label);
  });
  return result;
}

function fileSuffixLadder(tab: Tab, roots?: readonly WorkspaceRoot[]) {
  const { path, ws } = tab.route;
  if (tab.route.view !== "file" || !path) return [];
  const root = ws ? roots?.find((item) => item.key === ws) : undefined;
  const relative = !/^(?:[a-zA-Z]:[\\/]|[\\/])/.test(path);
  const dirs = [...(root && relative ? pathSegments(root.path) : []), ...dirParts(path)];
  return suffixTails(dirs);
}

export function tabLabels(
  open: readonly Tab[],
  t: Labels,
  roots?: readonly WorkspaceRoot[],
): Map<string, string> {
  const base = new Map(open.map((tab) => [tab.id, tabTitle(tab, t)]));
  const groups = new Map<string, Tab[]>();
  for (const tab of open) {
    const key = base.get(tab.id) ?? tab.id;
    groups.set(key, [...(groups.get(key) ?? []), tab]);
  }
  const result = new Map(base);
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const suffixes = shortestUniqueSuffixes(group.map((tab) => fileSuffixLadder(tab, roots)));
    group.forEach((tab, index) => {
      const baseLabel = base.get(tab.id) ?? tab.id;
      const suffix = suffixes[index];
      result.set(tab.id, suffix ? `${baseLabel} · ${suffix}` : baseLabel);
    });
  }
  return result;
}

export function tabDetail(tab: Tab, t: Labels, roots?: readonly WorkspaceRoot[]): string {
  const { view, path, ws } = tab.route;
  if (view === "file" && path) {
    const root = ws && roots && roots.length > 1 ? rootLabels(roots).get(ws) : undefined;
    return root ? `${root} · ${path}` : path;
  }
  return tabTitle(tab, t);
}

export function visibleTabs(
  { open, recent }: Tabs,
  current: string,
  available: number,
  widths?: ReadonlyMap<string, number>,
  overflowWidth = 36,
) {
  const tabs = open.slice(1);
  if (available <= 0 || tabs.length <= 1) return { visible: tabs, overflow: false };
  const widthOf = (id: string) =>
    Math.ceil(Math.min(tabMaxWidth, Math.max(40, widths?.get(id) ?? tabFallbackWidth)));
  const total = tabs.reduce((sum, tab) => sum + widthOf(tab.id), 0);
  if (total <= available) return { visible: tabs, overflow: false };

  const budget = Math.max(0, available - overflowWidth);
  const ids = new Set(tabs.map((tab) => tab.id));
  const seen = new Set<string>();
  const priority: string[] = [];
  for (const id of [current, ...recent]) {
    if (id !== "board" && ids.has(id) && !seen.has(id)) {
      seen.add(id);
      priority.push(id);
    }
  }
  for (const tab of tabs) {
    if (!seen.has(tab.id)) {
      seen.add(tab.id);
      priority.push(tab.id);
    }
  }

  const chosen = new Set<string>();
  let used = 0;
  for (const id of priority) {
    const width = widthOf(id);
    if (chosen.size === 0 && id === current) {
      chosen.add(id);
      used += width;
    } else if (used + width <= budget) {
      chosen.add(id);
      used += width;
    }
  }
  return { visible: tabs.filter((tab) => chosen.has(tab.id)), overflow: true };
}
