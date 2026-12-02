import type { LoginAuthEvent, LoginPromptEvent } from "@eevee/protocol";
import type { LoginStreamEvent } from "@eevee/protocol/client";
import { useCallback, useRef, useState } from "react";
import { api } from "../../../lib/api.ts";
import { t } from "../../../lib/i18n.ts";
import { useOAuthFlow } from "../useOAuthFlow.ts";

export type IndexedAuthEvent = {
  readonly id: number;
  readonly event: LoginAuthEvent;
};

let nextAuthEventId = 1;

export type ActiveProviderLogin = {
  readonly providerId: string;
  readonly sessionId: string;
  readonly authEvents: readonly IndexedAuthEvent[];
  readonly prompt?: LoginPromptEvent;
  readonly done?: string;
  readonly error?: string;
};

export function createActiveProviderLogin(
  providerId: string,
  sessionId: string,
): ActiveProviderLogin {
  return { providerId, sessionId, authEvents: [] };
}

export function applyProviderOAuthEvent(
  prev: ActiveProviderLogin | undefined,
  sessionId: string,
  event: LoginStreamEvent,
): ActiveProviderLogin | undefined {
  if (!prev || prev.sessionId !== sessionId) return prev;
  switch (event.type) {
    case "auth":
      return {
        ...prev,
        authEvents: [...prev.authEvents, { id: nextAuthEventId++, event: event.event }],
      };
    case "prompt":
      return { ...prev, prompt: event.prompt };
    case "complete":
      return {
        ...prev,
        prompt: undefined,
        done: t("providers.oauth.completed", { providerId: event.complete.providerId }),
      };
    case "error":
      return { ...prev, prompt: undefined, error: event.error.message };
  }
}

export function markProviderOAuthUnexpectedEnd(
  prev: ActiveProviderLogin | undefined,
  sessionId: string,
): ActiveProviderLogin | undefined {
  if (!prev || prev.sessionId !== sessionId) return prev;
  return { ...prev, prompt: undefined, error: t("providers.oauth.unexpectedEnd") };
}

export type UseProviderOAuthOptions = {
  readonly onComplete: (providerId: string) => Promise<void>;
  readonly onError: (message: string | undefined) => void;
  readonly onSelectProvider?: (providerId: string) => void;
};

export type UseProviderOAuthResult = {
  readonly login: ActiveProviderLogin | undefined;
  readonly promptInput: string;
  readonly setPromptInput: (value: string) => void;
  readonly startOAuth: (providerId: string) => Promise<void>;
  readonly submitPrompt: () => Promise<void>;
  readonly cancelLogin: () => Promise<void>;
};

export function useProviderOAuth({
  onComplete,
  onError,
  onSelectProvider,
}: UseProviderOAuthOptions): UseProviderOAuthResult {
  const {
    session: login,
    sessionRef: loginRef,
    setSession: setLogin,
    updateSession,
    callbacksRef,
    startFlow,
    cancelFlow,
  } = useOAuthFlow<ActiveProviderLogin, UseProviderOAuthOptions>({
    callbacks: { onComplete, onError, onSelectProvider },
    isSessionTerminal: (active) => active.done !== undefined || active.error !== undefined,
    cancelRemote: (active) => api.cancelLoginSession(active.providerId, active.sessionId),
  });

  const [promptInput, setPromptInput] = useState("");
  const promptInputRef = useRef(promptInput);
  promptInputRef.current = promptInput;

  const startOAuth = useCallback(
    async (providerId: string) => {
      callbacksRef.current.onError(undefined);
      callbacksRef.current.onSelectProvider?.(providerId);

      await startFlow<LoginStreamEvent>({
        open: async ({ signal, isCurrent }) => {
          const started = await api.startProviderLogin(providerId, { type: "oauth" }, signal);
          if (!isCurrent()) return undefined;
          setPromptInput("");
          return {
            session: createActiveProviderLogin(providerId, started.sessionId),
            stream: api.streamLoginSession(providerId, started.sessionId, { signal }),
          };
        },
        isTerminal: (event) => event.type === "complete" || event.type === "error",
        onEvent: async (event, { sessionId, isCurrent, callbacks }) => {
          if (!isCurrent()) return;
          setLogin((prev) => applyProviderOAuthEvent(prev, sessionId, event));
          if (event.type === "prompt") {
            setPromptInput(
              event.prompt.type === "select" ? (event.prompt.options[0]?.id ?? "") : "",
            );
          } else if (event.type === "complete") {
            await callbacks.onComplete(providerId);
          }
        },
        onUnexpectedEnd: ({ sessionId }) => {
          setLogin((prev) => markProviderOAuthUnexpectedEnd(prev, sessionId));
        },
        onError: (err, { callbacks }) => {
          callbacks.onError(err instanceof Error ? err.message : String(err));
        },
      });
    },
    [callbacksRef, setLogin, startFlow],
  );

  const submitPrompt = useCallback(async () => {
    const active = loginRef.current;
    if (!active?.prompt) return;
    try {
      await api.submitLoginInput(active.providerId, active.sessionId, {
        promptId: active.prompt.promptId,
        value: promptInputRef.current,
      });
      updateSession(active.sessionId, (prev) => ({ ...prev, prompt: undefined }));
      setPromptInput("");
    } catch (err) {
      callbacksRef.current.onError(err instanceof Error ? err.message : String(err));
    }
  }, [callbacksRef, loginRef, updateSession]);

  return {
    login,
    promptInput,
    setPromptInput,
    startOAuth,
    submitPrompt,
    cancelLogin: cancelFlow,
  };
}
