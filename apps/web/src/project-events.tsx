import {
  type ProjectHistoryCursors,
  type ProjectId,
  type ProjectState,
  type QuestionId,
  summarizeTicket,
  type TicketId,
  type TicketSummary,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "./api.ts";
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
  readonly error: string;
  readonly loadMore: () => Promise<boolean>;
};

export type QuestionLoadState = {
  readonly loading: boolean;
  readonly error: string;
};

type ProjectFeed = {
  readonly state: ProjectState | undefined;
  readonly error: string;
  readonly removed: boolean;
  readonly subscribe: Subscribe;
  readonly ticketsHistory: ProjectHistoryLoader;
  readonly questionsHistory: ProjectHistoryLoader;
  readonly todayHistory: ProjectHistoryLoader;
  readonly ensureTicket: (ticketId: TicketId) => Promise<TicketSummary | undefined>;
  readonly ensureQuestion: (
    questionId: QuestionId,
    opts?: { readonly force?: boolean },
  ) => Promise<void>;
  readonly questionStatus: ReadonlyMap<QuestionId, QuestionLoadState>;
  readonly isTicketDeleted: (ticketId: TicketId) => boolean;
};

const RECONNECT_MS = 2000;
const EMPTY_QUESTION_STATUS: ReadonlyMap<QuestionId, QuestionLoadState> = new Map();

const ProjectSignals = createContext<Subscribe>(() => () => {});
export const ProjectSignalsProvider = ProjectSignals.Provider;

export function useProjectSignal(listener: SignalListener) {
  const subscribe = useContext(ProjectSignals);
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => subscribe((signal) => latest.current(signal)), [subscribe]);
}

type Section = keyof ProjectHistoryCursors;
function projectReads() {
  return {
    controller: new AbortController(),
    loading: new Set<Section>(),
    tickets: new Map<TicketId, Promise<TicketSummary | undefined>>(),
    missing: new Set<TicketId>(),
    questions: new Map<QuestionId, string>(),
  };
}

export function useProjectFeed(projectId: ProjectId, onRemoved: () => void): ProjectFeed {
  const [state, setState] = useState<ProjectState>();
  const [error, setError] = useState("");
  const [removed, setRemoved] = useState(false);
  const [historyStatus, setHistoryStatus] = useState<Partial<Record<Section, QuestionLoadState>>>(
    {},
  );
  const [questionStatus, setQuestionStatus] =
    useState<ReadonlyMap<QuestionId, QuestionLoadState>>(EMPTY_QUESTION_STATUS);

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
    setHistoryStatus({});
    setQuestionStatus(EMPTY_QUESTION_STATUS);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let retry: ReturnType<typeof setTimeout> | undefined;
    modelRef.current = EMPTY_PROJECT_HISTORY_STATE;
    resetAsyncCaches();
    setState(undefined);
    setRemoved(false);
    setError("");

    const emit = (next: ProjectFeedSignal) => {
      for (const listener of [...listeners.current]) {
        try {
          listener(next);
        } catch (cause) {
          console.error(cause);
        }
      }
    };

    window.addEventListener(
      "online",
      () => {
        if (modelRef.current.state) emit({ type: "snapshot", state: modelRef.current.state });
      },
      { signal },
    );

    async function run() {
      let restart = false;
      let sawSnapshot = false;
      try {
        for await (const frame of api.streamProjectEvents(projectId, { signal })) {
          if (signal.aborted) return;
          setError("");
          if (frame.type === "removed") {
            setRemoved(true);
            removedCallback.current();
            return;
          }
          if (frame.type === "reset") {
            restart = true;
            break;
          }
          if (frame.type === "end") break;
          if (frame.type === "snapshot") {
            if (frame.state.projectId !== projectId)
              throw new Error("Project snapshot identity mismatch");
            sawSnapshot = true;
            resetAsyncCaches();
          }
          const step = foldProjectHistoryFrame(modelRef.current, frame);
          if (step.gap) {
            restart = true;
            break;
          }
          if (step.current !== modelRef.current) update(step.current);
          if (step.signal !== undefined) emit(step.signal);
        }
        if (!signal.aborted && !restart) setError("Disconnected. Reconnecting…");
      } catch (cause) {
        if (!signal.aborted) setError(errorMessage(cause));
      }
      if (!signal.aborted) retry = setTimeout(run, restart && sawSnapshot ? 0 : RECONNECT_MS);
    }

    void run();
    return () => {
      controller.abort();
      reads.current?.controller.abort();
      clearTimeout(retry);
    };
  }, [projectId, resetAsyncCaches, update]);

  const historyLoader = (key: Section): ProjectHistoryLoader => {
    const cursor = state?.history?.[key];
    return {
      hasMore: cursor !== undefined,
      loading: historyStatus[key]?.loading ?? false,
      error: historyStatus[key]?.error ?? "",
      async loadMore() {
        const session = reads.current;
        if (!session || cursor === undefined || session.loading.has(key)) return false;
        const { signal } = session.controller;
        const requested: ProjectHistoryCursors = { [key]: cursor };
        session.loading.add(key);
        setHistoryStatus((prev) => ({ ...prev, [key]: { loading: true, error: "" } }));
        let failure = "";
        try {
          const page = await api.getProjectHistory(projectId, requested, signal);
          if (signal.aborted) return false;
          update(mergeProjectHistoryPage(modelRef.current, requested, page));
          return true;
        } catch (error) {
          failure = errorMessage(error);
          return false;
        } finally {
          session.loading.delete(key);
          if (!signal.aborted)
            setHistoryStatus((prev) => ({ ...prev, [key]: { loading: false, error: failure } }));
        }
      },
    };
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
          if (cause instanceof EeveeApiError && cause.status === 404) session.missing.add(id);
          return undefined;
        })
        .finally(() => session.tickets.delete(id));
      session.tickets.set(id, request);
      return request;
    },
    [projectId, update],
  );

  const ensureQuestion = useCallback(
    async (id: QuestionId, opts?: { readonly force?: boolean }) => {
      const session = reads.current;
      const { state } = modelRef.current;
      if (!session || !state) return;
      const existing = state.questions.find((q) => q.id === id);
      if (existing && !existing.partial) return;
      const version = existing ? `${existing.status}:${existing.updatedAt}` : "missing";
      if (!opts?.force && session.questions.get(id) === version) return;
      session.questions.set(id, version);
      const { signal } = session.controller;
      setQuestionStatus((prev) => new Map(prev).set(id, { loading: true, error: "" }));
      let failure = "";
      try {
        const { item } = await api.getQuestion(projectId, id, signal);
        if (!signal.aborted && session.questions.get(id) === version)
          update(mergeFetchedQuestion(modelRef.current, item));
      } catch (error) {
        failure = errorMessage(error);
      } finally {
        if (!signal.aborted && session.questions.get(id) === version) {
          setQuestionStatus((prev) => {
            const next = new Map(prev);
            if (failure) next.set(id, { loading: false, error: failure });
            else next.delete(id);
            return next;
          });
        }
      }
    },
    [projectId, update],
  );

  const isTicketDeleted = useCallback(
    (ticketId: TicketId) => modelRef.current.deletedTicketIds.has(ticketId),
    [],
  );

  return {
    state,
    error,
    removed,
    subscribe,
    ticketsHistory: historyLoader("tickets"),
    questionsHistory: historyLoader("questions"),
    todayHistory: historyLoader("today"),
    ensureTicket,
    ensureQuestion,
    questionStatus,
    isTicketDeleted,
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
