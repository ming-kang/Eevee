import type { McpOAuthEvent } from "@eevee/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.ts";
import { t } from "../../lib/i18n.ts";
import { showToast } from "../../lib/toasts.ts";
import { useOAuthFlow } from "./useOAuthFlow.ts";

export type OAuthProgressEntry = {
  readonly id: number;
  readonly message: string;
};

let nextOAuthProgressId = 1;

export type OAuthUiSession = {
  readonly serverName: string;
  readonly sessionId: string;
  readonly authUrl?: string;
  readonly redirectHint?: string;
  readonly instructions?: string;
  readonly progress: readonly OAuthProgressEntry[];
  readonly redirectInput: string;
  readonly submittingInput: boolean;
  readonly done: boolean;
  readonly error?: string;
};

export function createOAuthUiSession(serverName: string, sessionId: string): OAuthUiSession {
  return {
    serverName,
    sessionId,
    progress: [],
    redirectInput: "",
    submittingInput: false,
    done: false,
  };
}

export function applyMcpOAuthEvent(
  prev: OAuthUiSession | undefined,
  sessionId: string,
  event: McpOAuthEvent,
): OAuthUiSession | undefined {
  if (!prev || prev.sessionId !== sessionId) return prev;
  switch (event.type) {
    case "auth_url":
      return {
        ...prev,
        authUrl: event.url,
        redirectHint: event.redirectUrl,
        instructions: event.instructions,
      };
    case "progress":
      return {
        ...prev,
        progress: [...prev.progress, { id: nextOAuthProgressId++, message: event.message }],
      };
    case "complete":
      return { ...prev, done: true };
    case "error":
      return { ...prev, error: event.message };
  }
}

export function markMcpOAuthUnexpectedEnd(
  prev: OAuthUiSession | undefined,
  sessionId: string,
): OAuthUiSession | undefined {
  if (!prev || prev.sessionId !== sessionId) return prev;
  return { ...prev, error: t("mcp.oauth.unexpectedEnd") };
}

export type UseMcpOAuthOptions = {
  readonly projectId?: string;
  readonly onRefresh: () => Promise<void>;
  readonly onError: (message: string | undefined) => void;
};

export type UseMcpOAuthResult = {
  readonly oauthSession: OAuthUiSession | undefined;
  readonly oauthMutatingServers: Readonly<Record<string, boolean>>;
  readonly startOAuth: (serverName: string) => Promise<void>;
  readonly submitOAuthRedirect: () => Promise<void>;
  readonly cancelOAuth: () => Promise<void>;
  readonly logoutOAuth: (serverName: string) => Promise<void>;
  readonly setOAuthRedirectInput: (value: string) => void;
  readonly dismissOAuth: (serverName?: string) => void;
};

export function useMcpOAuth({
  projectId,
  onRefresh,
  onError,
}: UseMcpOAuthOptions): UseMcpOAuthResult {
  const client = useMemo(() => api.mcp(projectId), [projectId]);
  const [oauthMutatingServers, setOauthMutatingServers] = useState<Record<string, boolean>>({});

  const {
    session: oauthSession,
    sessionRef: oauthSessionRef,
    setSession: setOauthSession,
    updateSession,
    callbacksRef,
    isScopeCurrent,
    startFlow,
    cancelFlow,
    dismissFlow,
  } = useOAuthFlow<
    OAuthUiSession,
    {
      readonly onRefresh: () => Promise<void>;
      readonly onError: (message: string | undefined) => void;
    }
  >({
    callbacks: { onRefresh, onError },
    resetKey: client,
    isSessionTerminal: (active) => active.done || active.error !== undefined,
    cancelRemote: (active) => client.cancelOAuth(active.serverName, active.sessionId),
  });

  useEffect(() => {
    void client;
    setOauthMutatingServers({});
  }, [client]);

  const dismissOAuth = useCallback(
    (serverName?: string) => {
      dismissFlow(
        serverName === undefined ? undefined : (active) => active.serverName === serverName,
      );
    },
    [dismissFlow],
  );

  const setOAuthRedirectInput = useCallback(
    (value: string) => {
      setOauthSession((prev) => (prev ? { ...prev, redirectInput: value } : prev));
    },
    [setOauthSession],
  );

  const startOAuth = useCallback(
    async (serverName: string) => {
      callbacksRef.current.onError(undefined);

      await startFlow<McpOAuthEvent>({
        open: async ({ signal }) => {
          const started = await client.startOAuth(serverName, signal);
          return {
            session: createOAuthUiSession(serverName, started.sessionId),
            stream: client.streamOAuth(serverName, started.sessionId, { signal }),
          };
        },
        isTerminal: (ev) => ev.type === "complete" || ev.type === "error",
        onEvent: async (ev, { sessionId, isCurrent, callbacks }) => {
          if (ev.type === "error" && !isCurrent()) return;
          setOauthSession((prev) => applyMcpOAuthEvent(prev, sessionId, ev));
          if (ev.type === "complete") {
            showToast(t("mcp.oauth.toastSuccess", { name: serverName }));
            await callbacks.onRefresh();
          }
        },
        onUnexpectedEnd: ({ sessionId }) => {
          setOauthSession((prev) => markMcpOAuthUnexpectedEnd(prev, sessionId));
        },
        onError: (err, { callbacks }) => {
          const msg = err instanceof Error ? err.message : String(err);
          setOauthSession((prev) =>
            prev && prev.serverName === serverName ? { ...prev, error: msg } : prev,
          );
          callbacks.onError(msg);
        },
      });
    },
    [callbacksRef, client, setOauthSession, startFlow],
  );

  const submitOAuthRedirect = useCallback(async () => {
    const active = oauthSessionRef.current;
    if (!active) return;
    const redirectUrl = active.redirectInput.trim();
    if (!redirectUrl) return;
    updateSession(active.sessionId, (prev) => ({
      ...prev,
      submittingInput: true,
      error: undefined,
    }));
    try {
      await client.submitOAuthInput(active.serverName, active.sessionId, { redirectUrl });
      if (!isScopeCurrent(client)) return;
      updateSession(active.sessionId, (prev) => ({
        ...prev,
        submittingInput: false,
        redirectInput: "",
        progress: [
          ...prev.progress,
          { id: nextOAuthProgressId++, message: t("mcp.oauth.redirectSubmitted") },
        ],
      }));
    } catch (err) {
      if (!isScopeCurrent(client)) return;
      updateSession(active.sessionId, (prev) => ({
        ...prev,
        submittingInput: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [client, isScopeCurrent, oauthSessionRef, updateSession]);

  const logoutOAuth = useCallback(
    async (serverName: string) => {
      setOauthMutatingServers((prev) => ({ ...prev, [serverName]: true }));
      callbacksRef.current.onError(undefined);
      try {
        await client.logoutOAuth(serverName);
        if (!isScopeCurrent(client)) return;
        dismissFlow((active) => active.serverName === serverName);
        await callbacksRef.current.onRefresh();
        if (!isScopeCurrent(client)) return;
        showToast(t("mcp.oauth.toastLoggedOut", { name: serverName }));
      } catch (err) {
        if (isScopeCurrent(client)) {
          callbacksRef.current.onError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (isScopeCurrent(client)) {
          setOauthMutatingServers((prev) => {
            const copy = { ...prev };
            delete copy[serverName];
            return copy;
          });
        }
      }
    },
    [callbacksRef, client, dismissFlow, isScopeCurrent],
  );

  return {
    oauthSession,
    oauthMutatingServers,
    startOAuth,
    submitOAuthRedirect,
    cancelOAuth: cancelFlow,
    logoutOAuth,
    setOAuthRedirectInput,
    dismissOAuth,
  };
}
