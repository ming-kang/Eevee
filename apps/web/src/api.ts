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

const inFlightQueries = new WeakMap<object, Map<number, InFlightEntry>>();

export function useQuery<T>(
  load: (signal: AbortSignal) => Promise<T>,
  revision = 0,
  enabled = true,
) {
  const [result, setResult] = useState<{ data?: T; error?: string }>({});
  const lastLoad = useRef(load);
  useEffect(() => {
    const loadChanged = lastLoad.current !== load;
    if (loadChanged) {
      lastLoad.current = load;
      setResult({});
    }
    if (!enabled) return;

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
  }, [load, revision, enabled]);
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
