import {
  type ProjectId,
  type QuestionId,
  summarizeTicket,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, keepStreaming } from "./api.ts";
import { isOffline, watchConnection } from "./connection.ts";
import { type Problem, toProblem } from "./error-messages.ts";
import {
  applyFetchedQuestion,
  applyFetchedTicket,
  applyMissingTicket,
  applyProjectHistoryPage,
  applyProjectSnapshot,
  createInFlightMap,
  createProjectFeedModel,
  createTicketWatch,
  historyCursorOf,
  type ProjectFeedModel,
  type ProjectView,
  selectProjectState,
} from "./project-events-core.ts";

export type ProjectHistoryLoader = {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly error?: Problem;
  readonly loadMore: () => Promise<boolean>;
};

type ProjectFeed = {
  readonly state: ProjectView | undefined;
  readonly error: Problem | undefined;
  readonly removed: boolean;
  readonly ticketsHistory: ProjectHistoryLoader;
  readonly ensureTicket: (ticketId: TicketId) => Promise<TicketSummary | undefined>;
  /** Keeps looking for a Ticket until it is found or known to be missing, or the watch is ended. */
  readonly watchTicket: (ticketId: TicketId, changed: () => void) => () => void;
  readonly ensureQuestion: (questionId: QuestionId) => Promise<void>;
  readonly unavailableQuestions: ReadonlySet<QuestionId>;
  readonly isTicketGone: (ticketId: TicketId) => boolean;
};

const IDLE: Pick<ProjectHistoryLoader, "loading" | "error"> = { loading: false };
const NO_QUESTIONS: ReadonlySet<QuestionId> = new Set();

const ProjectStateContext = createContext<ProjectView | undefined>(undefined);
export const ProjectStateProvider = ProjectStateContext.Provider;

export function useProjectState(): ProjectView | undefined {
  return useContext(ProjectStateContext);
}

type Session = {
  readonly projectId: ProjectId;
  readonly controller: AbortController;
  readonly reads: ReturnType<typeof createInFlightMap>;
  watch?: ReturnType<typeof createTicketWatch>;
  loadingHistory: boolean;
};

function openSession(projectId: ProjectId): Session {
  return {
    projectId,
    controller: new AbortController(),
    reads: createInFlightMap(),
    loadingHistory: false,
  };
}

export function useProjectFeed(projectId: ProjectId, onRemoved: () => void): ProjectFeed {
  const [model, setModel] = useState<ProjectFeedModel>(createProjectFeedModel);
  const [error, setError] = useState<Problem>();
  const [removed, setRemoved] = useState(false);
  const [historyStatus, setHistoryStatus] = useState(IDLE);
  const [unavailableQuestions, setUnavailableQuestions] = useState(NO_QUESTIONS);

  const modelRef = useRef<ProjectFeedModel>(model);
  const sessionRef = useRef<Session | undefined>(undefined);
  const removedCallback = useRef(onRemoved);
  removedCallback.current = onRemoved;

  const sessionFor = useCallback((id: ProjectId): Session => {
    const current = sessionRef.current;
    if (current && current.projectId === id && !current.controller.signal.aborted) return current;
    current?.controller.abort();
    const next = openSession(id);
    sessionRef.current = next;
    return next;
  }, []);

  const update = useCallback((change: (current: ProjectFeedModel) => ProjectFeedModel) => {
    const next = change(modelRef.current);
    modelRef.current = next;
    setModel(next);
  }, []);

  useEffect(() => {
    sessionFor(projectId);
    modelRef.current = createProjectFeedModel();
    setModel(modelRef.current);
    setHistoryStatus(IDLE);
    setUnavailableQuestions(NO_QUESTIONS);
    setRemoved(false);
    setError(undefined);

    const leave = () => {
      setRemoved(true);
      removedCallback.current();
      return "done" as const;
    };

    const stop = keepStreaming(async ({ signal, alive }) => {
      let firstFrame = true;
      try {
        for await (const frame of api.streamProjectEvents(projectId, { signal })) {
          if (signal.aborted) return "done";
          alive();
          if (frame.type === "removed") return leave();
          if (frame.type === "snapshot") {
            if (frame.state.projectId !== projectId)
              throw new Error("Project snapshot identity mismatch");
            update((current) => applyProjectSnapshot(current, frame.state, firstFrame));
            firstFrame = false;
          }
        }
        return "dropped";
      } catch (cause) {
        if (!signal.aborted && isApiError(cause, "project_not_found")) return leave();
        throw cause;
      }
    }, setError);

    return () => {
      stop();
      sessionRef.current?.controller.abort();
    };
  }, [projectId, sessionFor, update]);

  const cursor = historyCursorOf(model);
  const ticketsHistory: ProjectHistoryLoader = {
    hasMore: cursor !== undefined,
    ...historyStatus,
    async loadMore() {
      const session = sessionFor(projectId);
      const pageCursor = historyCursorOf(modelRef.current);
      if (!pageCursor || session.loadingHistory) return false;
      const { signal } = session.controller;
      session.loadingHistory = true;
      setHistoryStatus({ loading: true });
      let failure: Problem | undefined;
      try {
        const page = await api.getProjectHistory(projectId, pageCursor, signal);
        if (signal.aborted) return false;
        update((current) => applyProjectHistoryPage(current, page));
        return true;
      } catch (cause) {
        failure = toProblem(cause);
        return false;
      } finally {
        session.loadingHistory = false;
        if (!signal.aborted) setHistoryStatus({ loading: false, error: failure });
      }
    },
  };

  const ensureTicket = useCallback(
    (id: TicketId): Promise<TicketSummary | undefined> => {
      const session = sessionFor(projectId);
      const current = modelRef.current;
      if (current.missingTicketIds.has(id)) return Promise.resolve(undefined);
      const live = current.live?.tickets.find((ticket) => ticket.id === id);
      if (live) return Promise.resolve(live);
      const extra = current.extraTickets.get(id);
      if (extra) return Promise.resolve(extra);
      const { signal } = session.controller;
      return session.reads.run(`t:${id}`, () =>
        api
          .getTicket(projectId, id, signal)
          .then(({ ticket }) => {
            if (signal.aborted) return undefined;
            const summary = summarizeTicket(ticket);
            update((state) => applyFetchedTicket(state, summary));
            return summary;
          })
          .catch((cause: unknown) => {
            if (!signal.aborted && isApiError(cause, "ticket_not_found"))
              update((state) => applyMissingTicket(state, id));
            return undefined;
          }),
      );
    },
    [projectId, sessionFor, update],
  );

  const watchTicket = useCallback(
    (id: TicketId, changed: () => void) => {
      const session = sessionFor(projectId);
      if (!session.watch) {
        const watch = createTicketWatch(
          async (wanted) =>
            !!(await ensureTicket(wanted)) || modelRef.current.missingTicketIds.has(wanted),
        );
        const unsubscribe = watchConnection(() => {
          if (!isOffline()) watch.retry();
        });
        session.controller.signal.addEventListener("abort", () => {
          unsubscribe();
          watch.stop();
        });
        session.watch = watch;
      }
      return session.watch.watch(id, changed);
    },
    [projectId, sessionFor, ensureTicket],
  );

  const ensureQuestion = useCallback(
    async (id: QuestionId) => {
      const session = sessionFor(projectId);
      const current = modelRef.current;
      if (
        current.extraQuestions.has(id) ||
        current.live?.questions.some((question) => question.id === id)
      )
        return;
      const { signal } = session.controller;
      try {
        const { item } = await session.reads.run(`q:${id}`, () =>
          api.getQuestion(projectId, id, signal),
        );
        if (!signal.aborted) update((state) => applyFetchedQuestion(state, item));
      } catch {
        if (!signal.aborted) setUnavailableQuestions((ids) => new Set(ids).add(id));
      }
    },
    [projectId, sessionFor, update],
  );

  const isTicketGone = useCallback(
    (ticketId: TicketId) => modelRef.current.missingTicketIds.has(ticketId),
    [],
  );

  const state = useMemo(() => selectProjectState(model), [model]);

  return {
    state,
    error,
    removed,
    ticketsHistory,
    ensureTicket,
    watchTicket,
    ensureQuestion,
    unavailableQuestions,
    isTicketGone,
  };
}

export function useNow(intervalMs: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
