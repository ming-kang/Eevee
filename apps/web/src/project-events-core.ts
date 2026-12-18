import {
  applyProjectChange,
  type BackgroundTaskId,
  type BackgroundTaskRecord,
  type EeveeEvent,
  type EeveeEventOf,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
  type ProjectChange,
  type ProjectHistoryCursors,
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
import type { Translate } from "./i18n-core.ts";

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
  | { readonly kind: "run"; readonly workerId: WorkerId }
  | { readonly kind: "task"; readonly taskId: BackgroundTaskId; readonly workerId: WorkerId };

export function timelineItemTarget(item: TimelineItem): TimelineTarget | undefined {
  if (item.kind === "task") {
    const workerId = item.started?.workerId ?? item.ended?.workerId;
    return workerId === undefined ? undefined : { kind: "task", taskId: item.taskId, workerId };
  }
  if (item.kind === "event" && item.event.type === "run.steered") {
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
  if (event.type === "ticket.status") {
    if (event.data.to === "failed") return "failed";
    if (event.data.to === "blocked") return "blocked";
  }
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
    if (event.type === "ticket.status" && event.data.from === event.data.to) continue;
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

export function describeEvent(event: EeveeEvent, t: Translate): string {
  switch (event.type) {
    case "ticket.created":
      return t("Ticket created");
    case "ticket.edited":
      return t("Ticket edited");
    case "ticket.status":
      return t("{from} → {to}", {
        from: t(event.data.from),
        to: t(event.data.to),
      });
    case "ticket.seen":
      return t("Failures seen");
    case "ticket.deleted":
      return t("Ticket deleted");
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
        event.data.accepted === true
          ? "Report accepted: {description}"
          : event.data.accepted === false
            ? "Report not accepted: {description}"
            : "Report described: {description}",
        { description: event.data.description },
      );
    case "todo.checked":
      return t(event.data.done ? "Checked: {text}" : "Unchecked: {text}", {
        text: event.data.text,
      });
    case "task.started":
      return t("Task started: {command}", { command: event.data.command });
    case "task.ended":
      return event.data.exitCode === undefined
        ? t("Task {status}", { status: t(event.data.status) })
        : t("Task {status}, exit code {code}", {
            status: t(event.data.status),
            code: event.data.exitCode,
          });
    case "run.ended":
      switch (event.data.outcome) {
        case "review":
          return t(event.data.reportRef ? "Report ready" : "Run ended");
        case "blocked":
          return t(event.data.reportRef ? "Blocked: report ready" : "Blocked");
        case "stopped":
          return t("Run stopped");
        case "failed":
          return t("Run failed: {reason}", { reason: event.data.reason ?? t("failed") });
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
    case "today.changed":
      return t("Today {date} updated", { date: event.data.date });
    case "ticket.mentioned":
      return t("Mentioned in Today {date}", { date: event.data.date });
  }
}

export function taskLabel(item: Extract<TimelineItem, { kind: "task" }>, t: Translate): string {
  const command = item.started?.data.command ?? item.taskId;
  if (item.ended === undefined) return t("Task started: {command}", { command });
  const status = t(item.ended.data.status);
  return item.ended.data.exitCode === undefined
    ? t("{command} · {status}", { command, status })
    : t("{command} · {status}, exit code {code}", {
        command,
        status,
        code: item.ended.data.exitCode,
      });
}

export function relativeTime(at: number, now: number, locale: string): string {
  const seconds = Math.round((at - now) / 1000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" });
  const abs = Math.abs(seconds);
  if (abs < 45) return format.format(0, "second");
  if (abs < 45 * 60) return format.format(Math.round(seconds / 60), "minute");
  if (abs < 22 * 3600) return format.format(Math.round(seconds / 3600), "hour");
  return format.format(Math.round(seconds / 86_400), "day");
}

const AGE_UNITS = [
  ["day", 86_400],
  ["hour", 3600],
  ["minute", 60],
] as const;

export function shortAge(at: number, now: number, locale: string): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 45)
    return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "second");
  if (seconds >= 7 * 86_400)
    return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(at);
  const [unit, size] = AGE_UNITS.find(([, size]) => seconds >= size) ?? AGE_UNITS[2];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "narrow" }).format(
    Math.max(1, Math.round(seconds / size)),
  );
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

function appendMissing<T>(rows: T[], extra: T[], key: (row: T) => string) {
  if (!extra.length) return rows;
  const present = new Set(rows.map(key));
  const added = extra.filter((row) => !present.has(key(row)));
  return added.length ? [...rows, ...added] : rows;
}

export function mergeProjectHistoryPage(
  current: ProjectHistoryState,
  requested: ProjectHistoryCursors,
  page: ProjectHistoryPage,
): ProjectHistoryState {
  if (!current.state) return current;
  const { history: old, ...state } = current.state;
  const history = { ...old };
  for (const key of Object.keys(requested) as (keyof ProjectHistoryCursors)[]) {
    if (old?.[key] !== requested[key]) return current;
    delete history[key];
    const next = page.history?.[key];
    if (next !== undefined && next !== requested[key]) Object.assign(history, { [key]: next });
  }
  const tickets = appendMissing(
    state.tickets,
    page.tickets.filter((t) => !current.deletedTicketIds.has(t.id)),
    (t) => t.id,
  );
  const questions = appendMissing(state.questions, page.questions, (q) => q.id);
  const today = appendMissing(state.today, page.today, (d) => d.date);
  if (today !== state.today) today.sort((a, b) => b.date.localeCompare(a.date));
  return {
    ...current,
    state: { ...state, tickets, questions, today, ...(Object.keys(history).length && { history }) },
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
