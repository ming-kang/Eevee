import type { ProjectId } from "@eevee/protocol";
import { formatHash, type ProjectRoute, parseHash } from "../route.ts";
import type { Labels } from "./labels.ts";
import { forget, recall, remember } from "./storage.ts";

export type Tab = { id: string; route: ProjectRoute; title?: string };
type Tabs = { open: Tab[]; recent: string[]; closed: Tab[] };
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

export function visibleTabs({ open, recent }: Tabs, current: string, available: number) {
  const tabs = open.slice(1);
  const overflow = tabs.length > 1 && tabs.length * 119 > available;
  if (!overflow) return { visible: tabs, overflow };
  const count = Math.max(1, Math.floor((available - 36) / 119));
  const keep = new Set([current, ...recent].filter((key) => key !== "board"));
  const visible = new Set([...keep].slice(0, count));
  return { visible: tabs.filter((tab) => visible.has(tab.id)), overflow };
}
