import { EeveeClient } from "@eevee/protocol/client";
import { useCallback, useEffect, useRef, useState } from "react";

export const api = new EeveeClient({ baseUrl: "" });
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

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

const inFlightQueries = new WeakMap<object, Map<number, InFlightEntry>>();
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
  if (prefix === undefined) {
    queryCache.clear();
    return;
  }
  for (const key of queryCache.keys()) {
    if (key.startsWith(prefix)) queryCache.delete(key);
  }
}

export function useQuery<T>(
  load: (signal: AbortSignal) => Promise<T>,
  revision = 0,
  enabled = true,
  options?: QueryCacheOptions,
) {
  const cacheKey = options?.cacheKey;
  const staleTimeMs = options?.staleTimeMs;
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
    if (!enabled) return;

    if (cacheKey && revision === 0 && staleTimeMs !== undefined) {
      const cached = queryCache.get(cacheKey);
      if (cached && Date.now() - cached.at < staleTimeMs) {
        setResult((previous) =>
          previous.data === cached.data && !previous.error ? previous : { data: cached.data as T },
        );
        return;
      }
    }

    let byRevision = inFlightQueries.get(load);
    if (!byRevision) {
      byRevision = new Map();
      inFlightQueries.set(load, byRevision);
    }
    let entry = byRevision.get(revision);
    if (!entry) {
      const controller = new AbortController();
      const created: InFlightEntry = {
        controller,
        subscribers: 0,
        promise: Promise.resolve().then(() => load(controller.signal)),
      };
      byRevision.set(revision, created);
      created.promise.finally(() => {
        if (byRevision.get(revision) === created) byRevision.delete(revision);
      });
      entry = created;
    }
    entry.subscribers++;
    let active = true;
    const current = entry;
    current.promise.then(
      (data) => {
        if (cacheKey) writeQueryCache(cacheKey, data);
        if (active) setResult({ data: data as T });
      },
      (error) => {
        if (active) setResult((previous) => ({ data: previous.data, error: errorMessage(error) }));
      },
    );
    return () => {
      active = false;
      current.subscribers--;
      if (current.subscribers <= 0) {
        if (byRevision.get(revision) === current) byRevision.delete(revision);
        current.controller.abort();
      }
    };
  }, [load, revision, enabled, cacheKey, staleTimeMs]);
  return result;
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
