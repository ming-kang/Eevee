import type {
  InboxItem,
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  ProjectSummary,
  TicketActivity,
  TicketDisplayStatus,
  TicketId,
  TicketView,
} from "@eevee/protocol";
import type { ProjectSummariesStreamEvent } from "@eevee/protocol/client";
import type { Route } from "./router.ts";
import type { VisualStage } from "./transcript/types.ts";

export type InspectorTab = "spec" | "tasks" | "inbox";

export type InspectorState = {
  readonly open: boolean;
  readonly ticketId: TicketId | null;
  readonly tab: InspectorTab;
};

export const INITIAL_INSPECTOR_STATE: InspectorState = {
  open: false,
  ticketId: null,
  tab: "spec",
};

export function inspectTicketInPanel(
  state: InspectorState,
  ticketId: TicketId,
  tab?: InspectorTab,
): InspectorState {
  return {
    open: true,
    ticketId,
    tab: tab ?? state.tab,
  };
}

export function clearInspectedTicket(state: InspectorState): InspectorState {
  if (state.ticketId === null) return state;
  return { ...state, ticketId: null };
}

export function setInspectorTab(state: InspectorState, tab: InspectorTab): InspectorState {
  if (state.tab === tab) return state;
  return { ...state, tab };
}

export function closeInspector(state: InspectorState): InspectorState {
  if (!state.open) return state;
  return { ...state, open: false };
}

export function toggleInspector(
  state: InspectorState,
  fallbackTicketId?: TicketId | null,
): InspectorState {
  if (state.open) return { ...state, open: false };
  return {
    ...state,
    open: true,
    ticketId: state.ticketId ?? fallbackTicketId ?? null,
  };
}

export function syncInspectorWithRoute(state: InspectorState, route: Route): InspectorState {
  if (route.name === "project" && route.section.kind === "ticket") {
    if (state.ticketId === route.section.ticketId) return state;
    return { ...state, ticketId: route.section.ticketId };
  }
  return state;
}

export function reconcileInspectorWithTickets(
  state: InspectorState,
  tickets: readonly TicketView[],
): InspectorState {
  if (state.ticketId === null) return state;
  if (tickets.some((item) => item.ticket.id === state.ticketId)) return state;
  return { ...state, ticketId: null };
}

const DISPLAY_STATUS_RANK: Readonly<Record<TicketDisplayStatus, number>> = {
  needs_you: 0,
  active: 1,
  draft: 2,
  done: 3,
  cancelled: 4,
};

const ACTIVITY_RANK: Readonly<Record<TicketActivity, number>> = {
  running: 0,
  failed: 1,
  queued: 2,
  idle: 3,
};

export function sortTicketsByPriority(tickets: readonly TicketView[]): TicketView[] {
  return [...tickets].sort((a, b) => {
    const statusDiff = DISPLAY_STATUS_RANK[a.displayStatus] - DISPLAY_STATUS_RANK[b.displayStatus];
    if (statusDiff !== 0) return statusDiff;
    if (a.displayStatus === "active") {
      const actA = a.activity ? ACTIVITY_RANK[a.activity] : 4;
      const actB = b.activity ? ACTIVITY_RANK[b.activity] : 4;
      if (actA !== actB) return actA - actB;
    }
    const timeA = a.ticket.closedAt ?? a.ticket.updatedAt;
    const timeB = b.ticket.closedAt ?? b.ticket.updatedAt;
    if (timeB !== timeA) return timeB - timeA;
    return a.ticket.id.localeCompare(b.ticket.id);
  });
}

export type InboxKindFilter = "all" | "question" | "review" | "failure";

export function partitionInboxItems(items: readonly InboxItem[]): {
  readonly pending: InboxItem[];
  readonly resolved: InboxItem[];
} {
  const pending: InboxItem[] = [];
  const resolved: InboxItem[] = [];
  for (const item of items) {
    if (item.status === "pending") pending.push(item);
    else resolved.push(item);
  }
  pending.sort((a, b) => b.createdAt - a.createdAt);
  resolved.sort((a, b) => b.updatedAt - a.updatedAt);
  return { pending, resolved };
}

export function filterInboxItemsByKind(
  items: readonly InboxItem[],
  kind: InboxKindFilter,
): readonly InboxItem[] {
  if (kind === "all") return items;
  return items.filter((item) => item.payload.kind === kind);
}

export function countInboxKinds(items: readonly InboxItem[]): {
  readonly question: number;
  readonly review: number;
  readonly failure: number;
  readonly distinctKinds: number;
} {
  let question = 0;
  let review = 0;
  let failure = 0;
  for (const item of items) {
    if (item.payload.kind === "question") question += 1;
    else if (item.payload.kind === "review") review += 1;
    else failure += 1;
  }
  const distinctKinds = (question > 0 ? 1 : 0) + (review > 0 ? 1 : 0) + (failure > 0 ? 1 : 0);
  return { question, review, failure, distinctKinds };
}

export function applyProjectSummariesEvent(
  prev: Readonly<Record<string, ProjectActivitySummary>>,
  event: ProjectSummariesStreamEvent,
): Record<string, ProjectActivitySummary> {
  switch (event.type) {
    case "snapshot":
      return { ...event.summaries };
    case "summary":
      return { ...prev, [event.projectId]: event.summary };
    case "removed": {
      if (!Object.hasOwn(prev, event.projectId)) return { ...prev };
      const next = { ...prev };
      delete next[event.projectId];
      return next;
    }
    case "end":
      return { ...prev };
  }
}

export function applyProjectStateVersionGuard(
  prev: ProjectState | undefined,
  next: ProjectState,
): ProjectState {
  if (prev === undefined || prev.projectId !== next.projectId) return next;
  return next.version >= prev.version ? next : prev;
}

export function upsertTicketInProjectState(
  prev: ProjectState | undefined,
  updated: TicketView,
): ProjectState | undefined {
  if (!prev) return prev;
  const idx = prev.tickets.findIndex((item) => item.ticket.id === updated.ticket.id);
  const tickets =
    idx === -1
      ? [updated, ...prev.tickets]
      : prev.tickets.map((item, i) => (i === idx ? updated : item));
  return { ...prev, tickets };
}

export function removeTicketFromProjectState(
  prev: ProjectState | undefined,
  ticketId: TicketId,
): ProjectState | undefined {
  if (!prev) return prev;
  return { ...prev, tickets: prev.tickets.filter((item) => item.ticket.id !== ticketId) };
}

export function upsertInboxInProjectState(
  prev: ProjectState | undefined,
  updated: InboxItem,
): ProjectState | undefined {
  if (!prev) return prev;
  const idx = prev.inbox.findIndex((item) => item.id === updated.id);
  const inbox =
    idx === -1
      ? [updated, ...prev.inbox]
      : prev.inbox.map((item, i) => (i === idx ? updated : item));
  return { ...prev, inbox };
}

export function projectActivityStage(summary: ProjectActivitySummary | undefined): VisualStage {
  if (!summary) return "idle";
  if (summary.failedCount > 0 || summary.routerActivity === "failed") return "blocked";
  if (summary.pendingInboxCount > 0) return "answer";
  if (summary.runningTicketCount > 0 || summary.routerActivity === "running") return "working";
  return "idle";
}

export type OtherProjectsActivity = {
  readonly pendingCount: number;
  readonly runningCount: number;
  readonly failedCount: number;
  readonly stage: VisualStage | null;
};

export function summarizeOtherProjectsActivity(
  projects: readonly ProjectSummary[],
  summaries: Readonly<Record<string, ProjectActivitySummary>>,
  activeProjectId: ProjectId | undefined,
): OtherProjectsActivity {
  let pendingCount = 0;
  let runningCount = 0;
  let failedCount = 0;
  for (const project of projects) {
    if (project.id === activeProjectId) continue;
    const summary = summaries[project.id];
    if (!summary) continue;
    pendingCount += summary.pendingInboxCount;
    runningCount += summary.runningTicketCount + (summary.routerActivity === "running" ? 1 : 0);
    failedCount += summary.failedCount + (summary.routerActivity === "failed" ? 1 : 0);
  }
  const stage: VisualStage | null =
    pendingCount > 0 ? "answer" : failedCount > 0 ? "blocked" : runningCount > 0 ? "working" : null;
  return { pendingCount, runningCount, failedCount, stage };
}

export function filterSwitcherProjects(
  projects: readonly ProjectSummary[],
  query: string,
): readonly ProjectSummary[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return projects;
  return projects.filter(
    (project) =>
      project.title.toLowerCase().includes(needle) ||
      project.workspaces.some((ws) => ws.toLowerCase().includes(needle)),
  );
}

export function routerActivityStage(
  activity: ProjectState["router"]["activity"] | undefined,
): VisualStage {
  if (activity === "running") return "working";
  if (activity === "failed") return "blocked";
  return "idle";
}

export function ticketVisualStage(view: TicketView): VisualStage {
  if (view.displayStatus === "needs_you") return "answer";
  if (view.displayStatus === "done") return "done";
  if (view.displayStatus === "cancelled") return "idle";
  if (view.displayStatus === "draft") return "idle";
  if (view.activity === "running") return "working";
  if (view.activity === "failed") return "blocked";
  if (view.activity === "queued") return "queued";
  return "idle";
}
