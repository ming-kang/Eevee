import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type AbortableSessionContext,
  type AbortableStreamContext,
  useAbortableSessionStream,
} from "../../lib/useAbortableAsync.ts";

export type OAuthFlowSession = {
  readonly sessionId: string;
};

export type UseOAuthFlowOptions<TSession extends OAuthFlowSession, TCallbacks> = {
  readonly callbacks: TCallbacks;
  readonly resetKey?: unknown;
  readonly isSessionTerminal: (session: TSession) => boolean;
  readonly cancelRemote: (session: TSession) => Promise<unknown>;
};

export type StartOAuthFlowOptions<TSession extends OAuthFlowSession, TEvent, TCallbacks> = {
  readonly open: (
    ctx: AbortableStreamContext & { readonly callbacks: TCallbacks },
  ) => Promise<{ readonly session: TSession; readonly stream: AsyncIterable<TEvent> } | undefined>;
  readonly isTerminal: (event: TEvent) => boolean;
  readonly onEvent: (
    event: TEvent,
    ctx: AbortableSessionContext<TCallbacks>,
  ) => void | Promise<void>;
  readonly onUnexpectedEnd?: (ctx: AbortableSessionContext<TCallbacks>) => void;
  readonly onError?: (
    error: unknown,
    ctx: AbortableStreamContext & {
      readonly sessionId?: string;
      readonly callbacks: TCallbacks;
    },
  ) => void;
};

export type UseOAuthFlowResult<TSession extends OAuthFlowSession, TCallbacks> = {
  readonly session: TSession | undefined;
  readonly sessionRef: RefObject<TSession | undefined>;
  readonly setSession: Dispatch<SetStateAction<TSession | undefined>>;
  readonly updateSession: (sessionId: string, updater: (prev: TSession) => TSession) => void;
  readonly callbacksRef: RefObject<TCallbacks>;
  readonly isScopeCurrent: (capturedKey: unknown) => boolean;
  readonly startFlow: <TEvent>(
    options: StartOAuthFlowOptions<TSession, TEvent, TCallbacks>,
  ) => Promise<void>;
  readonly cancelFlow: () => Promise<void>;
  readonly dismissFlow: (predicate?: (session: TSession) => boolean) => void;
  readonly abort: () => void;
};

export function useOAuthFlow<TSession extends OAuthFlowSession, TCallbacks>(
  options: UseOAuthFlowOptions<TSession, TCallbacks>,
): UseOAuthFlowResult<TSession, TCallbacks> {
  const { callbacks, resetKey, isSessionTerminal, cancelRemote } = options;
  const { abort, callbacksRef, runSession } = useAbortableSessionStream(callbacks);
  const [session, setSession] = useState<TSession | undefined>(undefined);

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const activeResetKeyRef = useRef(resetKey);
  const isTerminalRef = useRef(isSessionTerminal);
  isTerminalRef.current = isSessionTerminal;
  const cancelRemoteRef = useRef(cancelRemote);
  cancelRemoteRef.current = cancelRemote;

  useEffect(() => {
    activeResetKeyRef.current = resetKey;
    abort();
    setSession(undefined);
  }, [resetKey, abort]);

  const isScopeCurrent = useCallback(
    (capturedKey: unknown) => activeResetKeyRef.current === capturedKey,
    [],
  );

  const updateSession = useCallback((sessionId: string, updater: (prev: TSession) => TSession) => {
    setSession((prev) => (prev && prev.sessionId === sessionId ? updater(prev) : prev));
  }, []);

  const startFlow = useCallback(
    async <TEvent>(flow: StartOAuthFlowOptions<TSession, TEvent, TCallbacks>) => {
      const capturedKey = activeResetKeyRef.current;
      await runSession<TEvent>({
        open: async (ctx) => {
          const opened = await flow.open(ctx);
          if (!opened || !ctx.isCurrent() || activeResetKeyRef.current !== capturedKey) {
            return undefined;
          }
          setSession(opened.session);
          return { sessionId: opened.session.sessionId, stream: opened.stream };
        },
        isTerminal: flow.isTerminal,
        onEvent: async (event, ctx) => {
          if (activeResetKeyRef.current !== capturedKey) return;
          await flow.onEvent(event, ctx);
        },
        onUnexpectedEnd: (ctx) => {
          if (activeResetKeyRef.current !== capturedKey) return;
          flow.onUnexpectedEnd?.(ctx);
        },
        onError: (err, ctx) => {
          if (activeResetKeyRef.current !== capturedKey) return;
          flow.onError?.(err, ctx);
        },
      });
    },
    [runSession],
  );

  const cancelFlow = useCallback(async () => {
    const active = sessionRef.current;
    if (!active) return;
    abort();
    setSession(undefined);
    if (!isTerminalRef.current(active)) {
      await cancelRemoteRef.current(active).catch(() => undefined);
    }
  }, [abort]);

  const dismissFlow = useCallback(
    (predicate?: (current: TSession) => boolean) => {
      const active = sessionRef.current;
      if (!active) return;
      if (predicate === undefined || predicate(active)) {
        abort();
        setSession(undefined);
      }
    },
    [abort],
  );

  return {
    session,
    sessionRef,
    setSession,
    updateSession,
    callbacksRef,
    isScopeCurrent,
    startFlow,
    cancelFlow,
    dismissFlow,
    abort,
  };
}
