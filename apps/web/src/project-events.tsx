import type { ProjectState } from "@eevee/protocol";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "./api.ts";
import { foldProjectFrame, type ProjectFeedSignal } from "./project-events-core.ts";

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
          const step = foldProjectFrame(current, frame);
          if (frame.type === "snapshot") sawSnapshot = true;
          if (step.gap) {
            restart = true;
            break;
          }
          if (step.state !== current) {
            current = step.state;
            setState(current);
          }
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
