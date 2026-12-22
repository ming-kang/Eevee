import { API_PREFIX, ProjectId } from "@eevee/protocol";
import { createEeveeClient } from "@eevee/protocol/client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  connectedFetch,
  isOffline,
  onReconnect,
  reconnecting,
  suspectConnection,
} from "./connection.ts";
import { type Problem, toActionProblem, toProblem } from "./error-messages.ts";

const deletedProjects = new Set<ProjectId>();
const deletingProjects = new Set<ProjectId>();
const deletedHere = new Set<ProjectId>();
const workspaceRequests = new Map<ProjectId, Set<AbortController>>();

export const workspaceFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  const path = new URL(url, "http://workspace.invalid").pathname;
  const encodedId =
    path.startsWith(API_PREFIX) &&
    /^\/projects\/([^/]+)\/files(?:\/|$)/.exec(path.slice(API_PREFIX.length))?.[1];
  if (!encodedId || method.toUpperCase() !== "GET") return connectedFetch(input, init);
  const projectId = decodeURIComponent(encodedId);
  if (!ProjectId.is(projectId)) return connectedFetch(input, init);
  const controller = new AbortController();
  if (deletedProjects.has(projectId) || deletingProjects.has(projectId)) controller.abort();
  const parent = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const requests = workspaceRequests.get(projectId) ?? new Set<AbortController>();
  workspaceRequests.set(projectId, requests);
  requests.add(controller);
  try {
    const response = await connectedFetch(input, { ...init, signal });
    signal.throwIfAborted();
    return response;
  } finally {
    requests.delete(controller);
    if (!requests.size) workspaceRequests.delete(projectId);
  }
};

export const api = createEeveeClient({ baseUrl: "", fetch: workspaceFetch });

function abortWorkspaceRequests(projectId: ProjectId) {
  for (const request of workspaceRequests.get(projectId) ?? []) request.abort();
}

export function retireProject(projectId: ProjectId) {
  deletedProjects.add(projectId);
  abortWorkspaceRequests(projectId);
}

export function deletedInThisWindow(projectId: ProjectId) {
  return deletingProjects.has(projectId) || deletedHere.has(projectId);
}

export function isRetiredProject(projectId: ProjectId) {
  return deletedProjects.has(projectId);
}

export async function deleteProject(projectId: ProjectId) {
  deletingProjects.add(projectId);
  abortWorkspaceRequests(projectId);
  try {
    await api.deleteProject(projectId);
    deletedHere.add(projectId);
    retireProject(projectId);
  } finally {
    deletingProjects.delete(projectId);
    invalidateWorkspaceFiles(projectId);
  }
}

function isAbort(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

type InFlightEntry = {
  promise: Promise<unknown>;
  controller: AbortController;
  subscribers: number;
};

type CachedEntry = {
  data: unknown;
  at: number;
};

type QueryCacheOptions = {
  readonly cacheKey?: string;
  readonly staleTimeMs?: number;
};

type QueryKey = {
  generation: number;
  listeners: Set<() => void>;
  requests: number;
};

const queryKeys = new Map<string, QueryKey>();
const inFlightQueries = new WeakMap<object, Map<string, InFlightEntry>>();
const queryCache = new Map<string, CachedEntry>();
const MAX_QUERY_CACHE = 64;
const RECONNECT_MS = 2000;

function writeQueryCache(key: string, data: unknown) {
  queryCache.delete(key);
  queryCache.set(key, { data, at: Date.now() });
  while (queryCache.size > MAX_QUERY_CACHE) {
    const oldest = queryCache.keys().next().value;
    if (oldest === undefined) break;
    queryCache.delete(oldest);
  }
}

export function invalidateQueryCache(prefix?: string) {
  const matches = (key: string) => prefix === undefined || key.startsWith(prefix);
  for (const key of queryCache.keys()) {
    if (matches(key)) queryCache.delete(key);
  }
  for (const [key, state] of queryKeys) {
    if (!matches(key)) continue;
    state.generation++;
    for (const notify of state.listeners) notify();
  }
}

function getQueryKey(key: string) {
  let state = queryKeys.get(key);
  if (!state) {
    state = { generation: 0, listeners: new Set(), requests: 0 };
    queryKeys.set(key, state);
  }
  return state;
}

const loadAvailableModels = (signal: AbortSignal) => api.listModels({ available: true, signal });

export function useModelCatalog(scope: "available" | { provider: string } | undefined) {
  const provider = scope === "available" ? undefined : scope?.provider;
  const loadProvider = useCallback(
    (signal: AbortSignal) => api.listModels({ provider, signal }),
    [provider],
  );
  return useQuery(provider ? loadProvider : loadAvailableModels, 0, scope !== undefined, {
    cacheKey: provider ? `models:provider:${provider}` : "models:available",
    staleTimeMs: 30_000,
  });
}

export function invalidateModelCatalog() {
  invalidateQueryCache("models:");
}

export function invalidateWorkspaceFiles(projectId: ProjectId) {
  invalidateQueryCache(`file-tree:${projectId}:`);
  invalidateQueryCache(`file-search:${projectId}:`);
  invalidateQueryCache(`quick-open:${projectId}:`);
}

function pruneQueryKey(key: string, state: QueryKey) {
  if (!state.requests && !state.listeners.size) queryKeys.delete(key);
}

export function subscribeToQuery(key: string, notify: () => void) {
  const state = getQueryKey(key);
  state.listeners.add(notify);
  return () => {
    state.listeners.delete(notify);
    pruneQueryKey(key, state);
  };
}

export function fetchQuery<T>(
  load: (signal: AbortSignal) => Promise<T>,
  revision: number,
  cacheKey?: string,
) {
  const state = cacheKey ? getQueryKey(cacheKey) : undefined;
  const generation = state?.generation;
  const id = JSON.stringify([revision, cacheKey, generation]);
  let flights = inFlightQueries.get(load);
  if (!flights) {
    flights = new Map();
    inFlightQueries.set(load, flights);
  }
  const activeFlights = flights;
  let entry = activeFlights.get(id);
  if (!entry) {
    const controller = new AbortController();
    if (state) state.requests++;
    const created: InFlightEntry = {
      controller,
      subscribers: 0,
      promise: Promise.resolve().then(() => load(controller.signal)),
    };
    activeFlights.set(id, created);
    const cleanup = () => {
      if (activeFlights.get(id) === created) activeFlights.delete(id);
      if (cacheKey && state) {
        state.requests--;
        pruneQueryKey(cacheKey, state);
      }
    };
    void created.promise.then((data) => {
      if (cacheKey && generation === state?.generation && !controller.signal.aborted) {
        writeQueryCache(cacheKey, data);
      }
      cleanup();
    }, cleanup);
    entry = created;
  }
  const current = entry;
  current.subscribers++;
  return {
    promise: current.promise as Promise<T>,
    isCurrent: () => generation === state?.generation,
    release() {
      current.subscribers--;
      if (current.subscribers === 0 && activeFlights.get(id) === current) {
        activeFlights.delete(id);
        current.controller.abort();
      }
    },
  };
}

export function readQueryCache(key: string) {
  return queryCache.get(key);
}

export function useQuery<T>(
  load: (signal: AbortSignal) => Promise<T>,
  revision = 0,
  enabled = true,
  options?: QueryCacheOptions,
) {
  const cacheKey = options?.cacheKey;
  const staleTimeMs = options?.staleTimeMs;
  const subscribe = useCallback(
    (notify: () => void) => (cacheKey && enabled ? subscribeToQuery(cacheKey, notify) : () => {}),
    [cacheKey, enabled],
  );
  const getGeneration = useCallback(
    () => (cacheKey ? (queryKeys.get(cacheKey)?.generation ?? 0) : 0),
    [cacheKey],
  );
  const generation = useSyncExternalStore(subscribe, getGeneration, getGeneration);
  const [result, setResult] = useState<{ data?: T; error?: Problem }>(() => {
    if (cacheKey) {
      const cached = readQueryCache(cacheKey);
      if (cached) return { data: cached.data as T };
    }
    return {};
  });
  const lastLoad = useRef(load);
  const lastCacheKey = useRef(cacheKey);
  const unreached = useRef(false);
  const [reconnects, setReconnects] = useState(0);
  useEffect(
    () =>
      onReconnect(() => {
        if (unreached.current) setReconnects((count) => count + 1);
      }),
    [],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: a reconnect repeats an unanswered request.
  useEffect(() => {
    const loadChanged = lastLoad.current !== load;
    const keyChanged = lastCacheKey.current !== cacheKey;
    if (loadChanged || keyChanged) {
      lastLoad.current = load;
      lastCacheKey.current = cacheKey;
      const cached = cacheKey ? readQueryCache(cacheKey) : undefined;
      setResult(cached ? { data: cached.data as T } : {});
    }
    if (!enabled || generation !== getGeneration()) return;

    if (cacheKey && revision === 0 && staleTimeMs !== undefined) {
      const cached = readQueryCache(cacheKey);
      if (cached && Date.now() - cached.at < staleTimeMs) {
        setResult((previous) =>
          previous.data === cached.data && !previous.error ? previous : { data: cached.data as T },
        );
        return;
      }
    }

    unreached.current = false;
    const current = fetchQuery(load, revision, cacheKey);
    let active = true;
    void current.promise.then(
      (data) => {
        if (active && current.isCurrent()) setResult({ data });
      },
      (error) => {
        if (!active || !current.isCurrent() || isAbort(error)) return;
        const problem = toProblem(error);
        if (problem.offline) unreached.current = true;
        else setResult((previous) => ({ data: previous.data, error: problem }));
      },
    );
    return () => {
      active = false;
      current.release();
    };
  }, [load, revision, enabled, cacheKey, staleTimeMs, generation, getGeneration, reconnects]);
  if (lastLoad.current === load && lastCacheKey.current === cacheKey) return result;
  const cached = cacheKey ? readQueryCache(cacheKey) : undefined;
  return cached ? { data: cached.data as T } : {};
}

type StreamSession = {
  readonly signal: AbortSignal;
  readonly alive: () => void;
};
type StreamReader = (session: StreamSession) => Promise<"done" | "dropped" | "restart">;
type ProblemReport = (problem: Problem | undefined) => void;

export function keepStreaming(read: StreamReader, report: ProblemReport) {
  const controller = new AbortController();
  const { signal } = controller;
  const link = reconnecting(() => void run());
  let failures = 0;
  let startedAt = 0;
  const alive = () => {
    failures = 0;
    report(undefined);
  };
  async function run() {
    let problem: Problem | undefined;
    startedAt = Date.now();
    try {
      const outcome = await read({ signal, alive });
      if (signal.aborted || outcome === "done") return;
      if (outcome === "restart") return link.schedule(0);
    } catch (error) {
      if (signal.aborted) return;
      problem = toProblem(error);
    }
    failures++;
    if (problem && !problem.offline) report(problem);
    else {
      suspectConnection();
      if (failures > 2 && !isOffline()) report({ text: "Live updates stopped. Reconnecting…" });
    }
    link.schedule(Date.now() - startedAt > RECONNECT_MS ? 0 : RECONNECT_MS);
  }
  void run();
  return () => {
    controller.abort();
    link.stop();
  };
}

export function useStream<T>(
  connect: (signal: AbortSignal) => AsyncIterable<T>,
  receive: (event: T) => boolean | undefined,
  enabled = true,
) {
  const [error, setError] = useState<Problem>();
  useEffect(() => {
    if (!enabled) {
      setError(undefined);
      return;
    }
    return keepStreaming(async ({ signal, alive }) => {
      for await (const event of connect(signal)) {
        if (signal.aborted) return "done";
        alive();
        if (receive(event)) return "done";
      }
      return "dropped";
    }, setError);
  }, [connect, receive, enabled]);
  return error;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem>();
  const clear = useCallback(() => setError(undefined), []);
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (error) {
      setError(toActionProblem(error));
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, clear, run };
}
