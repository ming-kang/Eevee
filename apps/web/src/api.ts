import { type CompactConversationRequest, JsonValueSchema } from "@eevee/protocol";
import { EeveeApiError, EeveeClient, HttpTransport } from "@eevee/protocol/client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatRunError } from "./run-feedback.ts";

const deletedProjects = new Set<string>();
const deletingProjects = new Set<string>();
const workspaceRequests = new Map<string, Set<AbortController>>();

export const workspaceFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  const path = new URL(url, "http://workspace.invalid").pathname;
  const encodedId = /^\/api\/projects\/([^/]+)\/files(?:\/|$)/.exec(path)?.[1];
  if (!encodedId || method.toUpperCase() !== "GET") return fetch(input, init);
  const projectId = decodeURIComponent(encodedId);
  const controller = new AbortController();
  if (deletedProjects.has(projectId) || deletingProjects.has(projectId)) controller.abort();
  const parent = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const requests = workspaceRequests.get(projectId) ?? new Set<AbortController>();
  workspaceRequests.set(projectId, requests);
  requests.add(controller);
  try {
    const response = await fetch(input, { ...init, signal });
    signal.throwIfAborted();
    return response;
  } finally {
    requests.delete(controller);
    if (!requests.size) workspaceRequests.delete(projectId);
  }
};

export const api = new EeveeClient({ baseUrl: "", fetch: workspaceFetch });
const transport = new HttpTransport({ baseUrl: "" });

export async function compactRouter(projectId: string, input?: CompactConversationRequest) {
  const payload = await transport.post(
    `/projects/${encodeURIComponent(projectId)}/router/compact`,
    JsonValueSchema,
    input,
  );
  if (!payload || typeof payload !== "object" || !("ok" in payload) || payload.ok !== true)
    throw new Error("Invalid compaction response.");
  return {
    ok: payload.ok,
    compacted:
      "compacted" in payload && typeof payload.compacted === "boolean"
        ? payload.compacted
        : undefined,
    reason:
      "reason" in payload && typeof payload.reason === "string"
        ? payload.reason.trim() || undefined
        : undefined,
  };
}

function abortWorkspaceRequests(projectId: string) {
  for (const request of workspaceRequests.get(projectId) ?? []) request.abort();
}

export function retireProject(projectId: string) {
  deletedProjects.add(projectId);
  abortWorkspaceRequests(projectId);
}

export function isRetiredProject(projectId: string) {
  return deletedProjects.has(projectId);
}

export async function deleteProject(projectId: string) {
  deletingProjects.add(projectId);
  abortWorkspaceRequests(projectId);
  try {
    await api.deleteProject(projectId);
    retireProject(projectId);
  } finally {
    deletingProjects.delete(projectId);
    invalidateWorkspaceFiles(projectId);
  }
}

function isAbort(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

export function errorMessage(error: unknown) {
  if (error instanceof EeveeApiError && error.error.detail) {
    const detail = formatRunError(error.error.detail);
    if (detail.raw) return `${error.error.message}: ${detail.message}`;
  }
  return formatRunError(error instanceof Error ? error.message : String(error)).message;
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

export type QueryCacheOptions = {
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

export function invalidateModelCatalog() {
  invalidateQueryCache("models:");
  invalidateQueryCache("settings");
}

export function invalidateWorkspaceFiles(projectId: string) {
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
  const [result, setResult] = useState<{ data?: T; error?: string }>(() => {
    if (cacheKey) {
      const cached = queryCache.get(cacheKey);
      if (cached) return { data: cached.data as T };
    }
    return {};
  });
  const lastLoad = useRef(load);
  const lastCacheKey = useRef(cacheKey);
  useEffect(() => {
    const loadChanged = lastLoad.current !== load;
    const keyChanged = lastCacheKey.current !== cacheKey;
    if (loadChanged || keyChanged) {
      lastLoad.current = load;
      lastCacheKey.current = cacheKey;
      const cached = cacheKey ? queryCache.get(cacheKey) : undefined;
      setResult(cached ? { data: cached.data as T } : {});
    }
    if (!enabled || generation !== getGeneration()) return;

    if (cacheKey && revision === 0 && staleTimeMs !== undefined) {
      const cached = queryCache.get(cacheKey);
      if (cached && Date.now() - cached.at < staleTimeMs) {
        setResult((previous) =>
          previous.data === cached.data && !previous.error ? previous : { data: cached.data as T },
        );
        return;
      }
    }

    const current = fetchQuery(load, revision, cacheKey);
    let active = true;
    void current.promise.then(
      (data) => {
        if (active && current.isCurrent()) setResult({ data });
      },
      (error) => {
        if (active && current.isCurrent() && !isAbort(error)) {
          setResult((previous) => ({ data: previous.data, error: errorMessage(error) }));
        }
      },
    );
    return () => {
      active = false;
      current.release();
    };
  }, [load, revision, enabled, cacheKey, staleTimeMs, generation, getGeneration]);
  if (lastLoad.current === load && lastCacheKey.current === cacheKey) return result;
  const cached = cacheKey ? queryCache.get(cacheKey) : undefined;
  return cached ? { data: cached.data as T } : {};
}

export function useStream<T>(
  connect: (signal: AbortSignal) => AsyncIterable<T>,
  receive: (event: T) => boolean | undefined,
  enabled = true,
) {
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) {
      setError("");
      return;
    }
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function run() {
      try {
        for await (const event of connect(controller.signal)) {
          if (controller.signal.aborted) return;
          setError("");
          if (receive(event)) return;
        }
        if (!controller.signal.aborted) setError("Disconnected. Reconnecting…");
      } catch (error) {
        if (!controller.signal.aborted) setError(errorMessage(error));
      }
      if (!controller.signal.aborted) retry = setTimeout(run, 2000);
    }
    void run();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [connect, receive, enabled]);
  return error;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run };
}
