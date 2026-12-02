import { type RefObject, useCallback, useEffect, useRef } from "react";

export type AbortableAsyncGuard = () => boolean;

export type AbortableAsyncRunner = {
  readonly run: <T>(
    task: (signal: AbortSignal, isCurrent: AbortableAsyncGuard) => Promise<T>,
  ) => Promise<T | undefined>;
  readonly abort: () => void;
  readonly dispose: () => void;
  readonly activate: () => void;
};

export function createAbortableRunner(): AbortableAsyncRunner {
  let mounted = true;
  let abortController: AbortController | undefined;
  let runId = 0;

  const abort = () => {
    runId += 1;
    abortController?.abort();
    abortController = undefined;
  };

  const activate = () => {
    mounted = true;
  };

  const dispose = () => {
    mounted = false;
    abort();
  };

  const run = async <T>(
    task: (signal: AbortSignal, isCurrent: AbortableAsyncGuard) => Promise<T>,
  ): Promise<T | undefined> => {
    if (!mounted) return undefined;
    abortController?.abort();
    const myRunId = ++runId;
    const controller = new AbortController();
    abortController = controller;
    const isCurrent: AbortableAsyncGuard = () =>
      mounted && !controller.signal.aborted && runId === myRunId;

    try {
      const result = await task(controller.signal, isCurrent);
      return isCurrent() ? result : undefined;
    } catch (err) {
      if (!isCurrent()) return undefined;
      throw err;
    } finally {
      if (abortController === controller) {
        abortController = undefined;
      }
    }
  };

  return { run, abort, dispose, activate };
}

export type UseAbortableAsyncResult = {
  readonly run: AbortableAsyncRunner["run"];
  readonly abort: () => void;
};

export function useAbortableAsync(): UseAbortableAsyncResult {
  const runnerRef = useRef<AbortableAsyncRunner | undefined>(undefined);
  if (!runnerRef.current) {
    runnerRef.current = createAbortableRunner();
  }

  useEffect(() => {
    const runner = runnerRef.current;
    if (!runner) return;
    runner.activate();
    return () => {
      runner.dispose();
    };
  }, []);

  const run = useCallback<AbortableAsyncRunner["run"]>(
    (task) => runnerRef.current?.run(task) ?? Promise.resolve(undefined),
    [],
  );

  const abort = useCallback(() => {
    runnerRef.current?.abort();
  }, []);

  return { run, abort };
}

export type KeyedAbortableAsyncRunner = {
  readonly run: <T>(
    key: string,
    task: (signal: AbortSignal, isCurrent: AbortableAsyncGuard) => Promise<T>,
  ) => Promise<T | undefined>;
  readonly abort: (key: string) => void;
  readonly abortAll: () => void;
  readonly dispose: () => void;
  readonly activate: () => void;
};

export function createKeyedAbortableRunner(): KeyedAbortableAsyncRunner {
  let mounted = true;
  let nextRunId = 0;
  const active = new Map<
    string,
    { readonly controller: AbortController; readonly runId: number }
  >();

  const abort = (key: string) => {
    const current = active.get(key);
    if (!current) return;
    active.delete(key);
    current.controller.abort();
  };

  const abortAll = () => {
    for (const entry of active.values()) {
      entry.controller.abort();
    }
    active.clear();
  };

  const activate = () => {
    mounted = true;
  };

  const dispose = () => {
    mounted = false;
    abortAll();
  };

  const run = async <T>(
    key: string,
    task: (signal: AbortSignal, isCurrent: AbortableAsyncGuard) => Promise<T>,
  ): Promise<T | undefined> => {
    if (!mounted) return undefined;
    abort(key);
    const runId = ++nextRunId;
    const controller = new AbortController();
    const entry = { controller, runId };
    active.set(key, entry);
    const isCurrent: AbortableAsyncGuard = () =>
      mounted && !controller.signal.aborted && active.get(key)?.runId === runId;

    try {
      const result = await task(controller.signal, isCurrent);
      return isCurrent() ? result : undefined;
    } catch (err) {
      if (!isCurrent()) return undefined;
      throw err;
    } finally {
      if (active.get(key) === entry) {
        active.delete(key);
      }
    }
  };

  return { run, abort, abortAll, dispose, activate };
}

export type UseKeyedAbortableAsyncResult = {
  readonly run: KeyedAbortableAsyncRunner["run"];
  readonly abort: (key: string) => void;
  readonly abortAll: () => void;
};

export function useKeyedAbortableAsync(): UseKeyedAbortableAsyncResult {
  const runnerRef = useRef<KeyedAbortableAsyncRunner | undefined>(undefined);
  if (!runnerRef.current) {
    runnerRef.current = createKeyedAbortableRunner();
  }

  useEffect(() => {
    const runner = runnerRef.current;
    if (!runner) return;
    runner.activate();
    return () => {
      runner.dispose();
    };
  }, []);

  const run = useCallback<KeyedAbortableAsyncRunner["run"]>(
    (key, task) => runnerRef.current?.run(key, task) ?? Promise.resolve(undefined),
    [],
  );

  const abort = useCallback((key: string) => {
    runnerRef.current?.abort(key);
  }, []);

  const abortAll = useCallback(() => {
    runnerRef.current?.abortAll();
  }, []);

  return { run, abort, abortAll };
}

export type AbortableStreamContext = {
  readonly signal: AbortSignal;
  readonly isCurrent: AbortableAsyncGuard;
};

export type RunAbortableStreamOptions<TEvent> = {
  readonly open: (ctx: AbortableStreamContext) => Promise<AsyncIterable<TEvent> | undefined>;
  readonly onEvent: (event: TEvent, ctx: AbortableStreamContext) => void | Promise<void>;
  readonly onEnd?: (ctx: AbortableStreamContext) => void | Promise<void>;
  readonly onError?: (error: unknown, ctx: AbortableStreamContext) => void;
};

export async function runAbortableStream<TEvent>(
  runner: Pick<AbortableAsyncRunner, "run">,
  options: RunAbortableStreamOptions<TEvent>,
): Promise<void> {
  await runner.run(async (signal, isCurrent) => {
    const ctx: AbortableStreamContext = { signal, isCurrent };
    try {
      const iterable = await options.open(ctx);
      if (!iterable || !isCurrent()) return;
      for await (const event of iterable) {
        if (!isCurrent()) return;
        await options.onEvent(event, ctx);
      }
      if (isCurrent()) {
        await options.onEnd?.(ctx);
      }
    } catch (err) {
      if (isCurrent()) {
        options.onError?.(err, ctx);
      }
    }
  });
}

export type UseAbortableStreamResult = {
  readonly abort: () => void;
  readonly run: <TEvent>(options: RunAbortableStreamOptions<TEvent>) => Promise<void>;
};

export function useAbortableStream(): UseAbortableStreamResult {
  const { run: runAsync, abort } = useAbortableAsync();

  const run = useCallback(
    async <TEvent>(options: RunAbortableStreamOptions<TEvent>) => {
      await runAbortableStream({ run: runAsync }, options);
    },
    [runAsync],
  );

  return { abort, run };
}

export type AbortableSessionContext<TCallbacks> = AbortableStreamContext & {
  readonly sessionId: string;
  readonly callbacks: TCallbacks;
};

export type OpenedAbortableSession<TEvent> = {
  readonly sessionId: string;
  readonly stream: AsyncIterable<TEvent>;
};

export type RunAbortableSessionOptions<TEvent, TCallbacks> = {
  readonly open: (
    ctx: AbortableStreamContext & { readonly callbacks: TCallbacks },
  ) => Promise<OpenedAbortableSession<TEvent> | undefined>;
  readonly onEvent: (
    event: TEvent,
    ctx: AbortableSessionContext<TCallbacks>,
  ) => void | Promise<void>;
  readonly isTerminal: (event: TEvent) => boolean;
  readonly onUnexpectedEnd?: (ctx: AbortableSessionContext<TCallbacks>) => void;
  readonly onError?: (
    error: unknown,
    ctx: AbortableStreamContext & {
      readonly sessionId?: string;
      readonly callbacks: TCallbacks;
    },
  ) => void;
};

export type UseAbortableSessionStreamResult<TCallbacks> = {
  readonly abort: () => void;
  readonly callbacksRef: RefObject<TCallbacks>;
  readonly runSession: <TEvent>(
    options: RunAbortableSessionOptions<TEvent, TCallbacks>,
  ) => Promise<void>;
};

export function useAbortableSessionStream<TCallbacks>(
  callbacks: TCallbacks,
): UseAbortableSessionStreamResult<TCallbacks> {
  const { abort, run } = useAbortableStream();
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const runSession = useCallback(
    async <TEvent>(options: RunAbortableSessionOptions<TEvent, TCallbacks>) => {
      let startedSessionId: string | undefined;
      let sawTerminal = false;

      await run<TEvent>({
        open: async (ctx) => {
          const opened = await options.open({ ...ctx, callbacks: callbacksRef.current });
          if (!opened || !ctx.isCurrent()) return undefined;
          startedSessionId = opened.sessionId;
          return opened.stream;
        },
        onEvent: async (event, ctx) => {
          if (options.isTerminal(event)) {
            sawTerminal = true;
          }
          if (!startedSessionId || !ctx.isCurrent()) return;
          await options.onEvent(event, {
            ...ctx,
            sessionId: startedSessionId,
            callbacks: callbacksRef.current,
          });
        },
        onEnd: (ctx) => {
          if (!sawTerminal && startedSessionId && ctx.isCurrent()) {
            options.onUnexpectedEnd?.({
              ...ctx,
              sessionId: startedSessionId,
              callbacks: callbacksRef.current,
            });
          }
        },
        onError: (err, ctx) => {
          options.onError?.(err, {
            ...ctx,
            sessionId: startedSessionId,
            callbacks: callbacksRef.current,
          });
        },
      });
    },
    [run],
  );

  return { abort, callbacksRef, runSession };
}
