import {
  type ProjectId,
  type ProjectState,
  type QuestionId,
  summarizeTicket,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { api, keepStreaming } from "./api.ts";
import { type Problem, toProblem } from "./error-messages.ts";
import {
  EMPTY_PROJECT_HISTORY_STATE,
  foldProjectHistoryFrame,
  mergeFetchedQuestion,
  mergeFetchedTicket,
  mergeProjectHistoryPage,
  type ProjectFeedSignal,
  type ProjectHistoryState,
} from "./project-events-core.ts";

type SignalListener = (signal: ProjectFeedSignal) => void;
type Subscribe = (listener: SignalListener) => () => void;

export type ProjectHistoryLoader = {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly error?: Problem;
  readonly loadMore: () => Promise<boolean>;
};

type ProjectFeed = {
  readonly state: ProjectState | undefined;
  readonly error: Problem | undefined;
  readonly removed: boolean;
  readonly subscribe: Subscribe;
  readonly ticketsHistory: ProjectHistoryLoader;
  readonly ensureTicket: (ticketId: TicketId) => Promise<TicketSummary | undefined>;
  readonly ensureQuestion: (questionId: QuestionId) => Promise<void>;
  readonly unavailableQuestions: ReadonlySet<QuestionId>;
  readonly isTicketGone: (ticketId: TicketId) => boolean;
};

const IDLE: Pick<ProjectHistoryLoader, "loading" | "error"> = { loading: false };
const NO_QUESTIONS: ReadonlySet<QuestionId> = new Set();

const ProjectSignals = createContext<Subscribe>(() => () => {});
export const ProjectSignalsProvider = ProjectSignals.Provider;

export function useProjectSignal(listener: SignalListener) {
  const subscribe = useContext(ProjectSignals);
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => subscribe((signal) => latest.current(signal)), [subscribe]);
}

function projectReads() {
  return {
    controller: new AbortController(),
    loadingHistory: false,
    tickets: new Map<TicketId, Promise<TicketSummary | undefined>>(),
    missing: new Set<TicketId>(),
    questions: new Set<QuestionId>(),
  };
}

export function useProjectFeed(projectId: ProjectId, onRemoved: () => void): ProjectFeed {
  const [state, setState] = useState<ProjectState>();
  const [error, setError] = useState<Problem>();
  const [removed, setRemoved] = useState(false);
  const [historyStatus, setHistoryStatus] = useState(IDLE);
  const [unavailableQuestions, setUnavailableQuestions] = useState(NO_QUESTIONS);

  const listeners = useRef(new Set<SignalListener>());
  const removedCallback = useRef(onRemoved);
  removedCallback.current = onRemoved;
  const modelRef = useRef<ProjectHistoryState>(EMPTY_PROJECT_HISTORY_STATE);
  const reads = useRef<ReturnType<typeof projectReads> | undefined>(undefined);
  const update = useCallback((next: ProjectHistoryState) => {
    modelRef.current = next;
    setState(next.state);
  }, []);

  const [subscribe] = useState<Subscribe>(() => (listener: SignalListener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  });

  const resetAsyncCaches = useCallback(() => {
    reads.current?.controller.abort();
    reads.current = projectReads();
    setHistoryStatus(IDLE);
    setUnavailableQuestions(NO_QUESTIONS);
  }, []);

  useEffect(() => {
    modelRef.current = EMPTY_PROJECT_HISTORY_STATE;
    resetAsyncCaches();
    setState(undefined);
    setRemoved(false);
    setError(undefined);

    const emit = (next: ProjectFeedSignal) => {
      for (const listener of [...listeners.current]) {
        try {
          listener(next);
        } catch (cause) {
          console.error(cause);
        }
      }
    };

    const leave = () => {
      setRemoved(true);
      removedCallback.current();
      return "done" as const;
    };

    const stop = keepStreaming(async ({ signal, alive }) => {
      let sawSnapshot = false;
      const restart = () => (sawSnapshot ? "restart" : "dropped");
      try {
        for await (const frame of api.streamProjectEvents(projectId, { signal })) {
          if (signal.aborted) return "done";
          alive();
          if (frame.type === "removed") return leave();
          if (frame.type === "reset") return restart();
          if (frame.type === "end") return "dropped";
          if (frame.type === "snapshot") {
            if (frame.state.projectId !== projectId)
              throw new Error("Project snapshot identity mismatch");
            sawSnapshot = true;
            resetAsyncCaches();
          }
          const step = foldProjectHistoryFrame(modelRef.current, frame);
          if (step.gap) return restart();
          if (step.current !== modelRef.current) update(step.current);
          if (step.signal !== undefined) emit(step.signal);
        }
        return "dropped";
      } catch (cause) {
        if (!signal.aborted && isApiError(cause, "project_not_found")) return leave();
        throw cause;
      }
    }, setError);

    return () => {
      stop();
      reads.current?.controller.abort();
    };
  }, [projectId, resetAsyncCaches, update]);

  const cursor = state?.history;
  const ticketsHistory: ProjectHistoryLoader = {
    hasMore: cursor !== undefined,
    ...historyStatus,
    async loadMore() {
      const session = reads.current;
      if (!session || !cursor || session.loadingHistory) return false;
      const { signal } = session.controller;
      session.loadingHistory = true;
      setHistoryStatus({ loading: true });
      let failure: Problem | undefined;
      try {
        const page = await api.getProjectHistory(projectId, cursor, signal);
        if (signal.aborted) return false;
        update(mergeProjectHistoryPage(modelRef.current, cursor, page));
        return true;
      } catch (error) {
        failure = toProblem(error);
        return false;
      } finally {
        session.loadingHistory = false;
        if (!signal.aborted) setHistoryStatus({ loading: false, error: failure });
      }
    },
  };

  const ensureTicket = useCallback(
    async (id: TicketId): Promise<TicketSummary | undefined> => {
      const session = reads.current;
      const { state, deletedTicketIds } = modelRef.current;
      if (!session || !state || deletedTicketIds.has(id)) return;
      const existing = state.tickets.find((t) => t.id === id);
      if (existing) return existing;
      if (session.missing.has(id)) return;
      const pending = session.tickets.get(id);
      if (pending) return pending;
      const { signal } = session.controller;
      const request = api
        .getTicket(projectId, id, signal)
        .then(({ ticket }) => {
          if (signal.aborted || modelRef.current.deletedTicketIds.has(id)) return;
          const next = mergeFetchedTicket(modelRef.current, summarizeTicket(ticket));
          update(next);
          return next.state?.tickets.find((item) => item.id === id);
        })
        .catch((cause) => {
          if (isApiError(cause, "ticket_not_found")) session.missing.add(id);
          return undefined;
        })
        .finally(() => session.tickets.delete(id));
      session.tickets.set(id, request);
      return request;
    },
    [projectId, update],
  );

  const ensureQuestion = useCallback(
    async (id: QuestionId) => {
      const session = reads.current;
      const { state } = modelRef.current;
      if (!session || !state || session.questions.has(id)) return;
      if (state.questions.some((question) => question.id === id)) return;
      session.questions.add(id);
      const { signal } = session.controller;
      try {
        const { item } = await api.getQuestion(projectId, id, signal);
        if (!signal.aborted) update(mergeFetchedQuestion(modelRef.current, item));
      } catch {
        if (!signal.aborted) setUnavailableQuestions((ids) => new Set(ids).add(id));
      }
    },
    [projectId, update],
  );

  const isTicketGone = useCallback(
    (ticketId: TicketId) =>
      modelRef.current.deletedTicketIds.has(ticketId) ||
      reads.current?.missing.has(ticketId) === true,
    [],
  );

  return {
    state,
    error,
    removed,
    subscribe,
    ticketsHistory,
    ensureTicket,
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
