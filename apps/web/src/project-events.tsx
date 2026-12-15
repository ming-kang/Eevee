import type { ProjectState } from "@eevee/protocol";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "./api.ts";
import {
  foldProjectFrame,
  type ProjectFeedSignal,
  sameProjectState,
  VERIFY_EVERY_EVENTS,
} from "./project-events-core.ts";

type SignalListener = (signal: ProjectFeedSignal) => void;
type Subscribe = (listener: SignalListener) => () => void;

type ProjectFeed = {
  readonly state: ProjectState | undefined;
  readonly error: string;
  readonly removed: boolean;
  readonly subscribe: Subscribe;
};

const RECONNECT_MS = 2000;

const ProjectSignals = createContext<Subscribe>(() => () => {});
export const ProjectSignalsProvider = ProjectSignals.Provider;

export function useProjectSignal(listener: SignalListener) {
  const subscribe = useContext(ProjectSignals);
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => subscribe((signal) => latest.current(signal)), [subscribe]);
}

export function useProjectFeed(projectId: string, onRemoved: () => void): ProjectFeed {
  const [state, setState] = useState<ProjectState>();
  const [error, setError] = useState("");
  const [removed, setRemoved] = useState(false);
  const listeners = useRef(new Set<SignalListener>());
  const removedCallback = useRef(onRemoved);
  removedCallback.current = onRemoved;
  const [subscribe] = useState<Subscribe>(() => (listener: SignalListener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let current: ProjectState | undefined;
    let resume = false;
    let applied = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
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
        if (current) emit({ type: "snapshot", state: current });
      },
      { signal },
    );

    const verify = async () => {
      const expected = current;
      if (expected === undefined) return;
      try {
        const fresh = await api.getProjectState(projectId, signal);
        if (signal.aborted || current !== expected || fresh.seq !== expected.seq) return;
        if (!sameProjectState(fresh, expected)) {
          console.warn("Eevee: folded project state differs from the engine snapshot", {
            seq: fresh.seq,
          });
          current = fresh;
          setState(fresh);
          emit({ type: "snapshot", state: fresh });
        }
      } catch {}
    };

    async function run() {
      let restart = false;
      try {
        const after = resume && current !== undefined ? current.seq : undefined;
        let replaying = after !== undefined;
        for await (const frame of api.streamProjectEvents(projectId, {
          signal,
          ...(after === undefined ? {} : { after }),
        })) {
          if (signal.aborted) return;
          setError("");
          if (frame.type === "removed") {
            setRemoved(true);
            removedCallback.current();
            return;
          }
          if (frame.type === "reset") {
            resume = false;
            restart = true;
            break;
          }
          if (frame.type === "end") break;
          const step = foldProjectFrame(current, frame, replaying);
          if (frame.type === "snapshot" || frame.type === "live") replaying = false;
          if (step.gap) {
            resume = false;
            restart = true;
            break;
          }
          if (step.state !== current) {
            current = step.state;
            setState(current);
          }
          resume = current !== undefined;
          if (step.signal === undefined) continue;
          emit(step.signal);
          if (step.signal.type === "event") {
            applied += 1;
            if (import.meta.env.DEV && applied % VERIFY_EVERY_EVENTS === 0) void verify();
          }
        }
        if (!signal.aborted && !restart) setError("Disconnected. Reconnecting…");
      } catch (cause) {
        if (!signal.aborted) setError(errorMessage(cause));
      }
      if (!signal.aborted) retry = setTimeout(run, restart ? 0 : RECONNECT_MS);
    }

    void run();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [projectId]);

  return { state, error, removed, subscribe };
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
