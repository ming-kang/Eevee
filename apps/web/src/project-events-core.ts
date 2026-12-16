import {
  applyEvent,
  type EeveeEvent,
  type EeveeEventOf,
  FAILED_TASK_STATUSES,
  type ProjectState,
  stateWithoutRouter,
  type Ticket,
  type TicketSummary,
} from "@eevee/protocol";
import type { ProjectEventsStreamEvent } from "@eevee/protocol/client";
import type { LocaleKey, Translate } from "./i18n-core.ts";

export const VERIFY_EVERY_EVENTS = 50;
export const RECENT_TASK_MS = 5 * 60 * 1000;
const ACTIVE_TASK_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "stopping"]);

export type ProjectFeedSignal =
  | { readonly type: "event"; readonly event: EeveeEvent }
  | { readonly type: "snapshot"; readonly state: ProjectState };

type FoldStep = {
  readonly state: ProjectState | undefined;
  readonly signal?: ProjectFeedSignal;
  readonly gap?: true;
};

export function foldProjectFrame(
  state: ProjectState | undefined,
  frame: ProjectEventsStreamEvent,
  replaying = false,
): FoldStep {
  switch (frame.type) {
    case "snapshot":
      return { state: frame.state, signal: { type: "snapshot", state: frame.state } };
    case "event": {
      if (state === undefined || frame.event.seq <= state.seq) return { state };
      if (frame.event.seq !== state.seq + 1) return { state, gap: true };
      return {
        state: applyEvent(state, frame.event),
        signal: { type: "event", event: frame.event },
      };
    }
    case "live": {
      const next = state && { ...state, router: frame.router };
      return replaying && next
        ? { state: next, signal: { type: "snapshot", state: next } }
        : { state: next };
    }
    default:
      return { state };
  }
}

export function sameProjectState(left: ProjectState, right: ProjectState): boolean {
  return JSON.stringify(stateWithoutRouter(left)) === JSON.stringify(stateWithoutRouter(right));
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
      readonly taskId: string;
      readonly started?: TaskStarted;
      readonly ended?: TaskEnded;
    };

export type TimelineRun = {
  readonly run: number | undefined;
  readonly items: readonly TimelineItem[];
  readonly failed: boolean;
  readonly at: number;
};

export type TimelineTarget =
  | { readonly kind: "run"; readonly conversationId: number }
  | { readonly kind: "task"; readonly taskId: string; readonly conversationId: number };

export function timelineItemTarget(item: TimelineItem): TimelineTarget | undefined {
  if (item.kind === "task") {
    const conversationId = item.started?.conversationId ?? item.ended?.conversationId;
    return conversationId === undefined
      ? undefined
      : { kind: "task", taskId: item.taskId, conversationId };
  }
  if (item.kind === "event" && item.event.type === "run.steered") {
    return item.event.conversationId === undefined
      ? undefined
      : { kind: "run", conversationId: item.event.conversationId };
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
  const runs = new Map<string, { run: number | undefined; items: TimelineItem[]; at: number }>();
  const tasks = new Map<string, number>();
  for (const event of sorted) {
    if (event.type === "ticket.status" && event.data.from === event.data.to) continue;
    if (event.type === "progress.set" && !event.data.text) continue;
    const key = String(event.run ?? 0);
    let group = runs.get(key);
    if (group === undefined) {
      group = { run: event.run, items: [], at: event.at };
      runs.set(key, group);
    }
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
      if (existing?.kind === "task") {
        items[index as number] =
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
      run: group.run,
      items: group.items,
      at: group.at,
      failed: group.items.some((item) => timelineItemTone(item) === "failed"),
    }))
    .sort((left, right) => (right.run ?? 0) - (left.run ?? 0));
}

function statusLabel(t: Translate, status: string): string {
  return t(status as LocaleKey);
}

export function describeEvent(event: EeveeEvent, t: Translate): string {
  switch (event.type) {
    case "ticket.created":
      return t("Ticket created");
    case "ticket.edited":
      return t("Ticket edited");
    case "ticket.status":
      return t("{from} → {to}", {
        from: statusLabel(t, event.data.from),
        to: statusLabel(t, event.data.to),
      });
    case "ticket.seen":
      return t("Failures seen");
    case "ticket.deleted":
      return t("Ticket deleted");
    case "run.queued":
      return t("Queued at position {position}", { position: event.data.position });
    case "run.started":
      return t("Run {run} started", { run: event.run ?? 1 });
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
        ? t("Task {status}", { status: statusLabel(t, event.data.status) })
        : t("Task {status}, exit code {code}", {
            status: statusLabel(t, event.data.status),
            code: event.data.exitCode,
          });
    case "run.ended":
      switch (event.data.outcome) {
        case "review":
          return t("Report ready");
        case "blocked":
          return t("Blocked: report ready");
        case "stopped":
          return t("Run stopped");
        case "failed":
          return t("Run failed: {reason}", { reason: event.data.reason ?? t("failed") });
      }
      return t("Run ended");
    case "inbox.created":
      return t("Inbox item added");
    case "inbox.resolved":
      return t("Inbox item {how}", { how: statusLabel(t, event.data.how) });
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
  const status = statusLabel(t, item.ended.data.status);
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

type StripTaskEnd = {
  readonly at: number;
  readonly status: string;
  readonly exitCode?: number;
};

export type StripTask = {
  readonly taskId: string;
  readonly command: string;
  readonly startedAt: number;
  readonly ended?: StripTaskEnd;
};

function recent(task: StripTask, now: number): boolean {
  return task.ended === undefined || now - task.ended.at < RECENT_TASK_MS;
}

export function routerStripTasks(
  previous: readonly StripTask[],
  event: EeveeEvent,
  now: number,
): StripTask[] {
  const fresh = previous.filter((task) => recent(task, now));
  if (event.type === "task.started" && event.data.owner === "router") {
    if (fresh.some((task) => task.taskId === event.data.taskId)) return fresh;
    return [
      ...fresh,
      { taskId: event.data.taskId, command: event.data.command, startedAt: event.at },
    ];
  }
  if (event.type === "task.ended" && event.data.owner === "router") {
    const ended: StripTaskEnd = {
      at: event.at,
      status: event.data.status,
      ...(event.data.exitCode !== undefined ? { exitCode: event.data.exitCode } : {}),
    };
    if (!fresh.some((task) => task.taskId === event.data.taskId)) {
      return [
        ...fresh,
        {
          taskId: event.data.taskId,
          command: event.data.taskId,
          startedAt: event.at - event.data.durationMs,
          ended,
        },
      ];
    }
    return fresh.map((task) => (task.taskId === event.data.taskId ? { ...task, ended } : task));
  }
  return fresh.length === previous.length ? (previous as StripTask[]) : fresh;
}

export function seedStripTasks(
  previous: readonly StripTask[],
  records: readonly {
    readonly id: string;
    readonly command: string;
    readonly status: string;
    readonly startedAt: number;
    readonly endedAt?: number;
    readonly exitCode?: number;
  }[],
  now: number,
): StripTask[] {
  const known = new Set(previous.map((task) => task.taskId));
  const seeded = records
    .filter((record) => !known.has(record.id))
    .map((record): StripTask => {
      const active = record.endedAt === undefined || ACTIVE_TASK_STATUSES.has(record.status);
      return {
        taskId: record.id,
        command: record.command,
        startedAt: record.startedAt,
        ...(active
          ? {}
          : {
              ended: {
                at: record.endedAt ?? now,
                status: record.status,
                ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
              },
            }),
      };
    })
    .filter((task) => recent(task, now));
  return [...seeded, ...previous].sort((a, b) => a.startedAt - b.startedAt);
}

type StripSummary = {
  readonly label: "{count} failed" | "{count} running" | "{count} finished";
  readonly count: number;
};

export function stripSummary(tasks: readonly StripTask[]): StripSummary {
  const failed = tasks.filter((task) => task.ended && FAILED_TASK_STATUSES.has(task.ended.status));
  if (failed.length) return { label: "{count} failed", count: failed.length };
  const running = tasks.filter((task) => task.ended === undefined).length;
  if (running) return { label: "{count} running", count: running };
  return { label: "{count} finished", count: tasks.length };
}

export function pruneStripTasks(tasks: readonly StripTask[], now: number): StripTask[] {
  const kept = tasks.filter((task) => recent(task, now));
  return kept.length === tasks.length ? (tasks as StripTask[]) : kept;
}

export function ticketEventsTouchTasks(
  event: EeveeEvent,
  ticketId: string,
  conversationId?: number,
): boolean {
  return (
    event.ticketId === ticketId &&
    (conversationId === undefined || event.conversationId === conversationId) &&
    (event.type === "task.started" || event.type === "task.ended" || event.type === "run.ended")
  );
}

export function routerTaskEvent(event: EeveeEvent): boolean {
  return (
    (event.type === "task.started" || event.type === "task.ended") && event.data.owner === "router"
  );
}

export function mergeTicketDetail(summary: TicketSummary, detail: Ticket): Ticket {
  return {
    ...detail,
    title: summary.title,
    specVersion: Math.max(summary.specVersion, detail.specVersion),
    status: summary.status,
    acceptance: summary.acceptance,
    profile: summary.profile,
    todos: summary.todos,
    activeTasks: summary.activeTasks,
    failedTasks: summary.failedTasks,
    revision: summary.revision,
  };
}

export function mergeTimelineEvents(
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
