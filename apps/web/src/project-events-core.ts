import {
  applyProjectChange,
  type BackgroundTaskRecord,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
  type ProjectChange,
  type ProjectHistoryCursor,
  type ProjectHistoryPage,
  type ProjectState,
  type RouterQuestion,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import type { ProjectEventsStreamEvent, TaskOwner } from "@eevee/protocol/client";

export const RECENT_TASK_MS = 5 * 60 * 1000;

export type ProjectFeedSignal =
  | { readonly type: "change"; readonly change: ProjectChange }
  | { readonly type: "snapshot"; readonly state: ProjectState };

type FoldStep = {
  readonly state: ProjectState | undefined;
  readonly signal?: ProjectFeedSignal;
  readonly gap?: true;
};

export function foldProjectFrame(
  state: ProjectState | undefined,
  frame: ProjectEventsStreamEvent,
): FoldStep {
  switch (frame.type) {
    case "snapshot":
      return { state: frame.state, signal: { type: "snapshot", state: frame.state } };
    case "change": {
      if (state === undefined) return { state, gap: true };
      const { change } = frame;
      if (!(change.seq > change.previousSeq)) return { state, gap: true };
      if (change.seq <= state.seq) return { state };
      if (change.previousSeq !== state.seq) return { state, gap: true };
      try {
        return {
          state: applyProjectChange(state, change),
          signal: { type: "change", change },
        };
      } catch {
        return { state, gap: true };
      }
    }
    default:
      return { state };
  }
}

const RELATIVE_DAYS = 7;

export function absoluteTime(at: number, locale: string) {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at);
}

export function eventTime(at: number, now: number, locale: string) {
  const clock = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(at);
  return new Date(at).toDateString() === new Date(now).toDateString()
    ? clock
    : `${shortDate(at, now, locale)} ${clock}`;
}

function shortDate(at: number, now: number, locale: string) {
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(!sameYear && { year: "numeric" }),
  }).format(at);
}

export function relativeTime(at: number, now: number, locale: string): string {
  const seconds = Math.round((at - now) / 1000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  const abs = Math.abs(seconds);
  if (abs < 45) return locale.startsWith("zh") ? "刚刚" : format.format(0, "second");
  if (abs < 45 * 60) return format.format(Math.round(seconds / 60) || -1, "minute");
  if (abs < 22 * 3600) return format.format(Math.round(seconds / 3600) || -1, "hour");
  if (abs >= RELATIVE_DAYS * 86_400) return shortDate(at, now, locale);
  return format.format(Math.round(seconds / 86_400) || -1, "day");
}

type StripSummary = {
  readonly label: "{count} failed" | "{count} running" | "{count} finished";
  readonly count: number;
};

export function recentTasks(
  tasks: readonly BackgroundTaskRecord[],
  now: number,
): BackgroundTaskRecord[] {
  return tasks
    .filter(
      (task) =>
        isActiveTaskStatus(task.status) || now - (task.endedAt ?? task.startedAt) < RECENT_TASK_MS,
    )
    .sort((left, right) => left.startedAt - right.startedAt);
}

export function stripSummary(tasks: readonly BackgroundTaskRecord[]): StripSummary {
  const failed = tasks.filter((task) => FAILED_TASK_STATUSES.has(task.status));
  if (failed.length) return { label: "{count} failed", count: failed.length };
  const running = tasks.filter((task) => isActiveTaskStatus(task.status)).length;
  if (running) return { label: "{count} running", count: running };
  return { label: "{count} finished", count: tasks.length };
}

export function ticketMentionsStale(signal: ProjectFeedSignal, before?: number): boolean {
  if (before !== undefined) return false;
  return signal.type === "snapshot" || signal.change.router !== undefined;
}

export function ticketStale(signal: ProjectFeedSignal, ticketId: TicketId): boolean {
  if (signal.type === "snapshot") return true;
  return signal.change.tickets.some((ticket) => ticket.id === ticketId);
}

export function taskListStale(signal: ProjectFeedSignal, owner: TaskOwner): boolean {
  if (signal.type === "snapshot") return true;
  return owner.kind === "router" ? signal.change.routerTasks : ticketStale(signal, owner.ticketId);
}

export type ProjectHistoryState = {
  readonly state: ProjectState | undefined;
  readonly deletedTicketIds: ReadonlySet<TicketId>;
};

export const EMPTY_PROJECT_HISTORY_STATE: ProjectHistoryState = {
  state: undefined,
  deletedTicketIds: new Set(),
};

type HistoryFoldStep = {
  readonly current: ProjectHistoryState;
  readonly signal?: ProjectFeedSignal;
  readonly gap?: true;
};

export function foldProjectHistoryFrame(
  current: ProjectHistoryState,
  frame: ProjectEventsStreamEvent,
): HistoryFoldStep {
  const { state, signal, gap } = foldProjectFrame(current.state, frame);
  if (gap) return { current, gap };
  if (!state || !signal) return { current };
  if (signal.type === "snapshot")
    return { current: { state, deletedTicketIds: new Set() }, signal };
  const { change } = signal;
  let deletedTicketIds = current.deletedTicketIds;
  if (change.removedTicketIds.length || (deletedTicketIds.size && change.tickets.length)) {
    const ids = new Set(deletedTicketIds);
    for (const id of change.removedTicketIds) ids.add(id);
    for (const ticket of change.tickets) ids.delete(ticket.id);
    deletedTicketIds = ids;
  }
  return { current: { state, deletedTicketIds }, signal };
}

export function mergeProjectHistoryPage(
  current: ProjectHistoryState,
  requested: ProjectHistoryCursor,
  page: ProjectHistoryPage,
): ProjectHistoryState {
  if (current.state?.history?.tickets !== requested.tickets) return current;
  const { history: _, ...state } = current.state;
  const present = new Set(state.tickets.map(({ id }) => id));
  const older = page.tickets.filter(
    ({ id }) => !present.has(id) && !current.deletedTicketIds.has(id),
  );
  return {
    ...current,
    state: {
      ...state,
      tickets: [...state.tickets, ...older],
      ...(page.history && { history: page.history }),
    },
  };
}

export function mergeFetchedQuestion(
  current: ProjectHistoryState,
  item: RouterQuestion,
): ProjectHistoryState {
  if (current.state === undefined) return current;
  const { questions } = current.state;
  if (questions.some(({ id }) => id === item.id)) return current;
  return { ...current, state: { ...current.state, questions: [...questions, item] } };
}

export function mergeFetchedTicket(
  current: ProjectHistoryState,
  summary: TicketSummary,
): ProjectHistoryState {
  if (current.state === undefined || current.deletedTicketIds.has(summary.id)) return current;
  const { tickets } = current.state;
  if (tickets.some(({ id }) => id === summary.id)) return current;
  return { ...current, state: { ...current.state, tickets: [...tickets, summary] } };
}
