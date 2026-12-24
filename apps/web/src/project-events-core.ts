import {
  applyProjectChange,
  type BackgroundTaskId,
  type BackgroundTaskRecord,
  type EeveeEvent,
  type EeveeEventOf,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
  type ProjectChange,
  type ProjectHistoryCursor,
  type ProjectHistoryPage,
  type ProjectState,
  progressSummary,
  type RouterQuestion,
  type Ticket,
  type TicketEventsResponse,
  type TicketId,
  type TicketSummary,
  type WorkerId,
} from "@eevee/protocol";
import type { ProjectEventsStreamEvent, TaskOwner } from "@eevee/protocol/client";
import { TICKET_STATE_LABELS } from "./board.ts";
import type { Translate } from "./i18n-core.ts";
import { failureTitle } from "./run-feedback.ts";
import { type ReportTranscript, reportTranscript } from "./ticket-results-core.ts";
import { TASK_STATUS_LABELS } from "./worker-tasks-core.ts";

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

type TaskStarted = EeveeEventOf<"task.started">;
type TaskEnded = EeveeEventOf<"task.ended">;

export type TimelineItem =
  | { readonly kind: "event"; readonly event: EeveeEvent }
  | {
      readonly kind: "progress";
      readonly event: EeveeEventOf<"progress.set">;
      readonly count: number;
    }
  | {
      readonly kind: "task";
      readonly taskId: BackgroundTaskId;
      readonly started?: TaskStarted;
      readonly ended?: TaskEnded;
    };

export type TimelineRun = {
  readonly workerId?: WorkerId;
  readonly dispatchNo: number | undefined;
  readonly items: readonly TimelineItem[];
  readonly failed: boolean;
  readonly at: number;
};

export type TimelineTarget =
  | ReportTranscript
  | { readonly kind: "run"; readonly workerId: WorkerId }
  | { readonly kind: "task"; readonly taskId: BackgroundTaskId; readonly workerId: WorkerId };

export function timelineItemTarget(item: TimelineItem): TimelineTarget | undefined {
  if (item.kind === "task") {
    const workerId = item.started?.workerId ?? item.ended?.workerId;
    return workerId === undefined ? undefined : { kind: "task", taskId: item.taskId, workerId };
  }
  if (item.kind === "event" && item.event.type === "run.ended" && item.event.workerId) {
    return reportTranscript({ workerId: item.event.workerId, entryRef: item.event.data.replyRef });
  }
  if (
    item.kind === "event" &&
    (item.event.type === "run.assigned" ||
      item.event.type === "run.steered" ||
      item.event.type === "run.stopping")
  ) {
    return item.event.workerId === undefined
      ? undefined
      : { kind: "run", workerId: item.event.workerId };
  }
  return undefined;
}

export function timelineItemTone(item: TimelineItem): "failed" | "blocked" | undefined {
  if (item.kind === "task") {
    return item.ended !== undefined && FAILED_TASK_STATUSES.has(item.ended.data.status)
      ? "failed"
      : undefined;
  }
  if (item.kind === "progress") return undefined;
  const { event } = item;
  if (event.type === "run.ended") {
    if (event.data.outcome === "failed") return "failed";
    if (event.data.outcome === "blocked") return "blocked";
  }
  if (event.type === "ticket.status" && event.data.to === "blocked") return "blocked";
  return undefined;
}

export function buildTimeline(events: readonly EeveeEvent[]): TimelineRun[] {
  const sorted = [...events].sort((left, right) => left.seq - right.seq);
  const runs = new Map<
    WorkerId | "ticket",
    { workerId?: WorkerId; dispatchNo: number | undefined; items: TimelineItem[]; at: number }
  >();
  const tasks = new Map<string, number>();
  for (const event of sorted) {
    if (event.type === "progress.set" && !event.data.text) continue;
    const key = event.workerId ?? "ticket";
    let group = runs.get(key);
    if (group === undefined) {
      group = { workerId: event.workerId, dispatchNo: event.dispatchNo, items: [], at: event.at };
      runs.set(key, group);
    }
    group.dispatchNo ??= event.dispatchNo;
    group.at = Math.max(group.at, event.at);
    const items = group.items;
    if (event.type === "progress.set") {
      const last = items.at(-1);
      if (last?.kind === "progress") {
        items[items.length - 1] = { kind: "progress", event, count: last.count + 1 };
      } else {
        items.push({ kind: "progress", event, count: 1 });
      }
      continue;
    }
    if (event.type === "task.started" || event.type === "task.ended") {
      const taskKey = `${key}:${event.data.taskId}`;
      const index = tasks.get(taskKey);
      const existing = index === undefined ? undefined : items[index];
      if (index !== undefined && existing?.kind === "task") {
        items[index] =
          event.type === "task.started"
            ? { ...existing, started: event }
            : { ...existing, ended: event };
      } else {
        tasks.set(taskKey, items.length);
        items.push(
          event.type === "task.started"
            ? { kind: "task", taskId: event.data.taskId, started: event }
            : { kind: "task", taskId: event.data.taskId, ended: event },
        );
      }
      continue;
    }
    items.push({ kind: "event", event });
  }
  return [...runs.values()]
    .map((group) => ({
      workerId: group.workerId,
      dispatchNo: group.dispatchNo,
      items: group.items,
      at: group.at,
      failed: group.items.some((item) => timelineItemTone(item) === "failed"),
    }))
    .sort((left, right) => (right.dispatchNo ?? 0) - (left.dispatchNo ?? 0));
}

function taskOutcome(
  command: string,
  { status, exitCode }: Pick<BackgroundTaskRecord, "status" | "exitCode">,
  t: Translate,
): string {
  const params = { command, status: t(TASK_STATUS_LABELS[status]) };
  return exitCode === undefined
    ? t("{command} · {status}", params)
    : t("{command} · {status}, exit code {code}", { ...params, code: exitCode });
}

export function describeEvent(event: EeveeEvent, t: Translate): string {
  switch (event.type) {
    case "ticket.created":
      return t("Ticket created");
    case "ticket.edited":
      return t("Ticket edited");
    case "ticket.status": {
      const { from, to, reason } = event.data;
      if (to === "open") return t(from === "blocked" ? "No longer blocked" : "Reopened ticket");
      return reason ? t("Blocked: {reason}", { reason }) : t(TICKET_STATE_LABELS[to]);
    }
    case "ticket.seen":
      return t("Failures seen");
    case "ticket.deleted":
      return t("Ticket deleted");
    case "run.assigned":
      return t("Assigned: {title}", { title: event.data.title });
    case "run.stopping":
      return t(event.data.by === "user" ? "You asked it to stop" : "Router asked it to stop");
    case "run.queued":
      return t("Queued at position {position}", { position: event.data.position });
    case "run.started":
      return t("{worker} started", { worker: event.workerId ?? t("Worker") });
    case "run.steered":
      return t("Message: {preview}", { preview: event.data.preview });
    case "progress.set":
      return event.data.text;
    case "report.described":
      return t(
        event.data.saved
          ? "Report saved: {description}"
          : "Report description updated: {description}",
        { description: event.data.description },
      );
    case "todo.checked":
      return t(event.data.done ? "Checked: {text}" : "Unchecked: {text}", {
        text: event.data.text,
      });
    case "task.started":
      return t("Task started: {command}", { command: event.data.command });
    case "task.ended":
      return taskOutcome(t("Background task"), event.data, t);
    case "run.ended":
      switch (event.data.outcome) {
        case "review":
          return t(event.data.replyRef ? "Reply received" : "Run ended");
        case "blocked":
          return t(event.data.replyRef ? "Blocked: reply received" : "Blocked");
        case "stopped":
          return t("Run stopped");
        case "failed":
          return t("Run failed: {reason}", {
            reason: event.data.reason
              ? failureTitle({ reason: event.data.reason }, t)
              : t("Failed"),
          });
      }
      return t("Run ended");
    case "question.created":
      return t("Router asked a question");
    case "question.resolved":
      return t(event.data.how === "withdrawn" ? "Question withdrawn" : "Question answered");
    case "run.waiting":
      return t("Waiting for Router");
    case "router.run.started":
      return t("Router started");
    case "router.run.ended":
      return t("Router finished");
    case "router.notified":
      return t("Router notified");
  }
}

export function taskLabel(item: Extract<TimelineItem, { kind: "task" }>, t: Translate): string {
  const command = item.started?.data.command ?? item.taskId;
  if (item.ended === undefined) return t("Task started: {command}", { command });
  return taskOutcome(command, item.ended.data, t);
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

export function ticketTasksStale(signal: ProjectFeedSignal, ticketId: TicketId): boolean {
  if (signal.type === "snapshot") return true;
  return signal.change.tickets.some((ticket) => ticket.id === ticketId);
}

export function taskListStale(signal: ProjectFeedSignal, owner: TaskOwner): boolean {
  if (signal.type === "snapshot") return true;
  return owner.kind === "router"
    ? signal.change.routerTasks
    : signal.change.tickets.some((ticket) => ticket.id === owner.ticketId);
}

export function ticketTimelineStale(signal: ProjectFeedSignal, ticketId: TicketId): boolean {
  if (signal.type === "snapshot") return true;
  return signal.change.timelines.includes(ticketId);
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
  if (change.questions.some((q) => q.partial)) {
    const previous = new Map(current.state?.questions.map((q) => [q.id, q]));
    state.questions = state.questions.map((q) => {
      const full = previous.get(q.id);
      return q.partial &&
        full &&
        !full.partial &&
        full.status === q.status &&
        full.updatedAt === q.updatedAt
        ? full
        : q;
    });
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
  const index = questions.findIndex((existing) => existing.id === item.id);
  if (index === -1) {
    return {
      ...current,
      state: { ...current.state, questions: [...questions, item] },
    };
  }
  const existing = questions[index];
  if (
    !existing?.partial ||
    item.partial ||
    item.updatedAt < existing.updatedAt ||
    (existing.status !== "pending" && item.status === "pending")
  )
    return current;
  return {
    ...current,
    state: { ...current.state, questions: questions.with(index, item) },
  };
}

export function mergeFetchedTicket(
  current: ProjectHistoryState,
  summary: TicketSummary,
): ProjectHistoryState {
  if (current.state === undefined || current.deletedTicketIds.has(summary.id)) return current;
  const { tickets } = current.state;
  const index = tickets.findIndex((existing) => existing.id === summary.id);
  if (index === -1) {
    return {
      ...current,
      state: { ...current.state, tickets: [...tickets, summary] },
    };
  }
  const existing = tickets[index];
  if (!existing) return current;
  if (existing.revision > summary.revision) return current;
  if (summary.partial && !existing.partial) return current;
  if (!existing.partial && existing.revision === summary.revision) return current;
  return {
    ...current,
    state: { ...current.state, tickets: tickets.with(index, summary) },
  };
}

export function mergeTicketDetail(summary: TicketSummary, detail: Ticket): Ticket {
  const partial = summary.partial === true;
  const acceptance = partial && summary.status === "done" ? detail.acceptance : summary.acceptance;
  return {
    ...detail,
    workers: summary.workerProgress?.length
      ? detail.workers.map((worker) => {
          const live = summary.workerProgress?.find((row) => row.workerId === worker.id);
          if (!live) return worker;
          const progress =
            progressSummary(worker.progress) === live.progress ? worker.progress : live.progress;
          if (worker.phase === live.phase && progress === worker.progress) return worker;
          return { ...worker, phase: live.phase, progress };
        })
      : detail.workers,
    title: partial ? detail.title : summary.title,
    specVersion: Math.max(summary.specVersion, detail.specVersion),
    status: summary.status,
    blockedReason: summary.blockedReason,
    aside: summary.aside,
    acceptance,
    profile: partial ? detail.profile : summary.profile,
    todos: partial ? detail.todos : summary.todos,
    activeTasks: summary.activeTasks,
    failedTasks: summary.failedTasks,
    revision: summary.revision,
  };
}

function mergeTimelineEvents(
  current: readonly EeveeEvent[],
  incoming: readonly EeveeEvent[],
): EeveeEvent[] {
  if (!incoming.length) return current as EeveeEvent[];
  const bySeq = new Map(current.map((event) => [event.seq, event]));
  let changed = false;
  for (const event of incoming) {
    if (!bySeq.has(event.seq)) {
      bySeq.set(event.seq, event);
      changed = true;
    }
  }
  if (!changed) return current as EeveeEvent[];
  return [...bySeq.values()].sort((left, right) => left.seq - right.seq);
}

export type TimelineWindow = {
  readonly events: readonly EeveeEvent[];
  readonly more: boolean;
  readonly trimmed: boolean;
};

export const EMPTY_TIMELINE_WINDOW: TimelineWindow = {
  events: [],
  more: false,
  trimmed: false,
};

type TimelineRefreshResult = {
  readonly events: readonly EeveeEvent[];
  readonly more: boolean;
  readonly trimmedBefore?: number;
};

function hasTrimmedOlder(
  events: readonly EeveeEvent[],
  more: boolean,
  trimmedBefore: number | undefined,
): boolean {
  if (more || trimmedBefore === undefined) return false;
  const oldest = events[0]?.seq;
  return oldest === undefined || oldest > trimmedBefore;
}

export function applyTimelineEarlierPage(
  current: TimelineWindow,
  page: TicketEventsResponse,
): TimelineWindow {
  const events = mergeTimelineEvents(current.events, page.events);
  return {
    events,
    more: page.more,
    trimmed: hasTrimmedOlder(events, page.more, page.trimmedBefore),
  };
}

export function applyTimelineRefresh(
  current: TimelineWindow,
  refresh: TimelineRefreshResult,
): TimelineWindow {
  const incoming = mergeTimelineEvents([], refresh.events);
  const currentOldest = current.events[0]?.seq;
  const currentNewest = current.events.at(-1)?.seq;
  if (currentOldest === undefined || currentNewest === undefined) {
    return {
      events: incoming,
      more: refresh.more,
      trimmed: hasTrimmedOlder(incoming, refresh.more, refresh.trimmedBefore),
    };
  }
  const incomingOldest = incoming[0]?.seq;
  if (incomingOldest === undefined) {
    return refresh.more
      ? current
      : {
          events: [],
          more: false,
          trimmed: hasTrimmedOlder([], false, refresh.trimmedBefore),
        };
  }
  if (incomingOldest > currentNewest) {
    return {
      events: incoming,
      more: refresh.more,
      trimmed: hasTrimmedOlder(incoming, refresh.more, refresh.trimmedBefore),
    };
  }
  const events = mergeTimelineEvents(current.events, incoming);
  if (incomingOldest <= currentOldest || !refresh.more) {
    return {
      events,
      more: refresh.more,
      trimmed:
        !refresh.more &&
        (current.trimmed ||
          (refresh.trimmedBefore !== undefined &&
            (current.more || hasTrimmedOlder(events, false, refresh.trimmedBefore)))),
    };
  }
  return {
    events,
    more: current.more,
    trimmed:
      !current.more && (current.trimmed || hasTrimmedOlder(events, false, refresh.trimmedBefore)),
  };
}

export async function loadTimelineRefresh(
  fetchPage: (before?: number) => Promise<TicketEventsResponse>,
  stopAtSeq?: number,
): Promise<TimelineRefreshResult> {
  let events: EeveeEvent[] = [];
  let before: number | undefined;
  let more = false;
  let trimmedBefore: number | undefined;
  for (;;) {
    const page = await fetchPage(before);
    events = mergeTimelineEvents(events, page.events);
    more = page.more;
    if (page.trimmedBefore !== undefined) {
      trimmedBefore =
        trimmedBefore === undefined
          ? page.trimmedBefore
          : Math.max(trimmedBefore, page.trimmedBefore);
    }
    const oldest = page.events[0]?.seq;
    if (stopAtSeq === undefined || !page.more || oldest === undefined) break;
    if (oldest <= stopAtSeq) break;
    if (before !== undefined && oldest >= before) break;
    before = oldest;
  }
  return {
    events,
    more,
    ...(trimmedBefore === undefined ? {} : { trimmedBefore }),
  };
}
