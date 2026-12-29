import {
  type BackgroundTaskRecord,
  FAILED_TASK_STATUSES,
  isActiveTaskStatus,
  type ProjectHistoryCursor,
  type ProjectHistoryPage,
  type ProjectState,
  QuestionId,
  type RouterQuestion,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import type { Translate } from "./i18n-core.ts";

export const RECENT_TASK_MS = 5 * 60 * 1000;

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

export type RouterTaskIndicator = {
  readonly activeCount: number;
  readonly recentFailedCount: number;
  readonly tone: "running" | "failed" | "idle";
};

export function routerTaskIndicator(
  tasks: readonly Pick<BackgroundTaskRecord, "status" | "startedAt" | "endedAt">[],
  now: number,
): RouterTaskIndicator {
  let activeCount = 0;
  let recentFailedCount = 0;
  for (const task of tasks) {
    if (isActiveTaskStatus(task.status)) activeCount += 1;
    else if (
      FAILED_TASK_STATUSES.has(task.status) &&
      now - (task.endedAt ?? task.startedAt) < RECENT_TASK_MS
    ) {
      recentFailedCount += 1;
    }
  }
  return {
    activeCount,
    recentFailedCount,
    tone: activeCount > 0 ? "running" : recentFailedCount > 0 ? "failed" : "idle",
  };
}

export function routerTaskIndicatorLabel(indicator: RouterTaskIndicator, t: Translate): string {
  const base = t("Background tasks");
  if (indicator.tone === "running")
    return `${base} · ${t("{count} running", { count: indicator.activeCount })}`;
  if (indicator.tone === "failed")
    return `${base} · ${t("{count} failed", { count: indicator.recentFailedCount })}`;
  return base;
}

export type ProjectView = ProjectState & { readonly reconnects: number };

export function projectQueryRevision(
  state: ProjectView | undefined,
  scope: TicketId | "router",
  refresh: number,
) {
  const revisions = state?.revisions;
  const changed = scope === "router" ? revisions?.routerTasks : revisions?.tickets[scope];
  return `${state?.reconnects ?? 0}:${changed ?? 0}:${refresh}`;
}

export type ProjectFeedModel = {
  readonly live: ProjectState | undefined;
  readonly reconnects: number;
  readonly extraTickets: ReadonlyMap<TicketId, TicketSummary>;
  readonly extraQuestions: ReadonlyMap<QuestionId, RouterQuestion>;
  readonly historyCursor: ProjectHistoryCursor | undefined;
  readonly historyLoaded: boolean;
  readonly missingTicketIds: ReadonlySet<TicketId>;
};

export function createProjectFeedModel(): ProjectFeedModel {
  return {
    live: undefined,
    reconnects: 0,
    extraTickets: new Map(),
    extraQuestions: new Map(),
    historyCursor: undefined,
    historyLoaded: false,
    missingTicketIds: new Set(),
  };
}

export function applyProjectSnapshot(
  model: ProjectFeedModel,
  state: ProjectState,
  firstFrame = false,
): ProjectFeedModel {
  const liveIds = new Set(state.tickets.map(({ id }) => id));
  const missing = new Set([...model.missingTicketIds].filter((id) => !liveIds.has(id)));
  const extraTickets = new Map(model.extraTickets);
  if (model.live && (model.historyLoaded || extraTickets.size)) {
    for (const id of liveIds) extraTickets.delete(id);
    if ((state.history?.tickets ?? 0) > (model.live.history?.tickets ?? 0)) {
      for (const ticket of model.live.tickets) {
        if (ticket.closedAt !== undefined && !liveIds.has(ticket.id))
          extraTickets.set(ticket.id, ticket);
      }
    }
  }
  return {
    ...model,
    extraTickets,
    live: state,
    reconnects: firstFrame && model.live ? model.reconnects + 1 : model.reconnects,
    missingTicketIds: missing,
  };
}

export function applyProjectHistoryPage(
  model: ProjectFeedModel,
  page: ProjectHistoryPage,
): ProjectFeedModel {
  const extra = new Map(model.extraTickets);
  for (const ticket of page.tickets) extra.set(ticket.id, ticket);
  return {
    ...model,
    extraTickets: extra,
    historyCursor: page.history,
    historyLoaded: true,
  };
}

export function applyFetchedTicket(
  model: ProjectFeedModel,
  summary: TicketSummary,
): ProjectFeedModel {
  const extra = new Map(model.extraTickets);
  extra.set(summary.id, summary);
  return { ...model, extraTickets: extra };
}

export function applyMissingTicket(model: ProjectFeedModel, id: TicketId): ProjectFeedModel {
  const extra = new Map(model.extraTickets);
  extra.delete(id);
  return {
    ...model,
    extraTickets: extra,
    missingTicketIds: new Set([...model.missingTicketIds, id]),
  };
}

export function applyFetchedQuestion(
  model: ProjectFeedModel,
  item: RouterQuestion,
): ProjectFeedModel {
  const extra = new Map(model.extraQuestions);
  extra.set(item.id, item);
  return { ...model, extraQuestions: extra };
}

export function historyCursorOf(model: ProjectFeedModel): ProjectHistoryCursor | undefined {
  return model.historyLoaded ? model.historyCursor : model.live?.history;
}

export function selectProjectState(model: ProjectFeedModel): ProjectView | undefined {
  const { live } = model;
  if (!live) return undefined;
  const present = new Set(live.tickets.map(({ id }) => id));
  const extraTickets = [...model.extraTickets.values()].filter(({ id }) => !present.has(id));
  const questions = new Map(live.questions.map((question) => [question.id, question]));
  for (const [id, question] of model.extraQuestions) {
    if (!questions.has(id)) questions.set(id, question);
  }
  const cursor = historyCursorOf(model);
  const { history: _, ...rest } = live;
  return {
    ...rest,
    reconnects: model.reconnects,
    tickets: extraTickets.length ? [...live.tickets, ...extraTickets] : live.tickets,
    questions: [...questions.values()].sort(
      (a, b) => QuestionId.number(a.id) - QuestionId.number(b.id),
    ),
    ...(cursor && { history: cursor }),
  };
}

const FIRST_RETRY_MS = 1000;
const LONGEST_RETRY_MS = 30_000;

type Watch = {
  readonly listeners: Set<() => void>;
  failures: number;
  due: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
};

/** Looks Tickets up for as long as something shows them. `load` tells whether the answer is final. */
export function createTicketWatch(load: (id: TicketId) => Promise<boolean>) {
  const watches = new Map<TicketId, Watch>();
  let stopped = false;

  async function attempt(id: TicketId, watch: Watch) {
    watch.due = false;
    const final = await load(id);
    if (stopped) return;
    if (final) {
      watches.delete(id);
      for (const listener of watch.listeners) listener();
      return;
    }
    const delay = Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** watch.failures);
    watch.failures += 1;
    watch.timer = setTimeout(() => ready(id, watch), delay);
  }
  function ready(id: TicketId, watch: Watch) {
    clearTimeout(watch.timer);
    watch.timer = undefined;
    watch.due = true;
    if (watch.listeners.size) void attempt(id, watch);
  }

  return {
    /** Calls the listener once the Ticket is found or known to be missing. */
    watch(id: TicketId, listener: () => void): () => void {
      if (stopped) return () => {};
      const watch: Watch = watches.get(id) ?? { listeners: new Set(), failures: 0, due: true };
      watches.set(id, watch);
      const entry = () => listener();
      watch.listeners.add(entry);
      if (watch.due) void attempt(id, watch);
      return () => void watch.listeners.delete(entry);
    },
    /** The connection is back, so what failed is worth another try now. */
    retry() {
      for (const [id, watch] of watches) {
        watch.failures = 0;
        if (watch.timer !== undefined) ready(id, watch);
      }
    },
    stop() {
      stopped = true;
      for (const { timer } of watches.values()) clearTimeout(timer);
      watches.clear();
    },
  };
}

export function createInFlightMap() {
  const pending = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, load: () => Promise<T>): Promise<T> {
      const existing = pending.get(key);
      if (existing) return existing as Promise<T>;
      const request = load().finally(() => pending.delete(key));
      pending.set(key, request);
      return request;
    },
  };
}
