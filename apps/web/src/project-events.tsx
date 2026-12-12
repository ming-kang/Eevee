import type { MemoryPulse, ProjectState } from "@eevee/protocol";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api, errorMessage } from "./api.ts";
import {
  foldProjectFrame,
  type ProjectFeedSignal,
  sameProjectState,
  VERIFY_EVERY_EVENTS,
} from "./project-events-core.ts";

type SignalListener = (signal: ProjectFeedSignal) => void;
type Subscribe = (listener: SignalListener) => () => void;

/**
 * The memory forest's latest shape, pushed over /events at most once a second. Kept apart from
 * the event/snapshot signals so only the Memory panel re-renders when the Dreamer works.
 */
export type MemoryPulseSource = {
  readonly get: () => MemoryPulse | undefined;
  readonly subscribe: (listener: () => void) => () => void;
};

export type ProjectFeed = {
  readonly state: ProjectState | undefined;
  readonly error: string;
  readonly removed: boolean;
  readonly subscribe: Subscribe;
  readonly memory: MemoryPulseSource;
};

function createMemoryPulseSource(): MemoryPulseSource & {
  readonly set: (pulse: MemoryPulse | undefined) => void;
} {
  let current: MemoryPulse | undefined;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (pulse) => {
      if (pulse === current) return;
      current = pulse;
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const EMPTY_MEMORY_SOURCE: MemoryPulseSource = {
  get: () => undefined,
  subscribe: () => () => {},
};
const ProjectMemory = createContext<MemoryPulseSource>(EMPTY_MEMORY_SOURCE);
export const ProjectMemoryProvider = ProjectMemory.Provider;

export function useMemoryPulse(): MemoryPulse | undefined {
  const source = useContext(ProjectMemory);
  return useSyncExternalStore(source.subscribe, source.get, source.get);
}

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
  const [memory] = useState(createMemoryPulseSource);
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
    memory.set(undefined);

    const emit = (next: ProjectFeedSignal) => {
      for (const listener of [...listeners.current]) {
        try {
          listener(next);
        } catch (cause) {
          console.error(cause);
        }
      }
    };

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
          if (frame.type === "memory") {
            memory.set(frame.memory);
            continue;
          }
          const step = foldProjectFrame(current, frame);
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
  }, [projectId, memory]);

  return { state, error, removed, subscribe, memory };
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
