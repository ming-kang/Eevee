import { errorMessage } from "@eevee/agent";
import {
  type McpOAuthConfig,
  type McpOAuthCredentialStore,
  type McpOAuthNotifyEvent,
  type McpOAuthSession,
  McpOAuthSessionError,
  McpSignInCancelledError,
  type OAuthChallenge,
  startMcpOAuthSignIn,
} from "@eevee/mcp";
import type { McpOAuthEvent, StartMcpOAuthResponse } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { KeyedSessionRegistry } from "./session-registry.ts";
import type { BufferedSessionStream } from "./session-stream.ts";

export type StartMcpOAuthSessionOptions = {
  readonly storeKey: string;
  readonly serverName: string;
  readonly serverUrl: string;
  readonly store: McpOAuthCredentialStore;
  readonly settings?: McpOAuthConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly challenge?: OAuthChallenge;
  readonly beforeStart?: () => void;
  readonly onComplete?: (serverName: string) => Promise<void>;
};

type ManagedOAuthSession = {
  readonly sessionId: string;
  readonly storeKey: string;
  readonly serverName: string;
  readonly raw: McpOAuthSession;
  readonly stream: BufferedSessionStream<McpOAuthEvent>;
  cancelled: boolean;
};

function cancelOAuthSession(session: ManagedOAuthSession): void {
  session.cancelled = true;
  session.raw.cancel();
}

function toProtocolEvent(event: McpOAuthNotifyEvent): McpOAuthEvent {
  switch (event.type) {
    case "auth_url":
      return {
        type: "auth_url",
        url: event.url,
        redirectUrl: event.redirectUrl,
        ...(event.instructions === undefined ? {} : { instructions: event.instructions }),
      };
    case "progress":
      return { type: "progress", message: event.message };
  }
}

export class McpOAuthSessionManager {
  readonly #registry = new KeyedSessionRegistry<ManagedOAuthSession, McpOAuthEvent>();

  async start(options: StartMcpOAuthSessionOptions): Promise<StartMcpOAuthResponse> {
    const { storeKey } = options;
    const managed = await this.#registry.start(storeKey, async () => {
      await this.cancelWhere((key) => key === storeKey);
      this.#registry.assertOpen();
      options.beforeStart?.();

      let sessionId = "";
      const stream = this.#registry.createStream(() => sessionId);

      const raw = startMcpOAuthSignIn({
        name: options.serverName,
        serverUrl: options.serverUrl,
        store: options.store,
        ...(options.settings === undefined ? {} : { settings: options.settings }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.challenge === undefined ? {} : { challenge: options.challenge }),
        onEvent: (event) => {
          stream.emit(toProtocolEvent(event));
        },
      });

      sessionId = raw.id;
      const entry: ManagedOAuthSession = {
        sessionId,
        storeKey,
        serverName: options.serverName,
        raw,
        stream,
        cancelled: false,
      };

      stream.track(
        (async () => {
          try {
            await raw.done;
            if (!entry.cancelled && !this.#registry.closed) {
              const hasTokens = await options.store.hasTokens(
                options.serverName,
                options.serverUrl,
              );
              if (!hasTokens) {
                throw new EngineError(
                  502,
                  "oauth_credentials_missing",
                  `OAuth sign-in finished for MCP server "${options.serverName}", but no credentials were stored`,
                );
              }
              if (options.onComplete !== undefined) {
                stream.emit({ type: "progress", message: "Reconnecting MCP server..." });
                await options.onComplete(options.serverName);
              }
            }
            stream.complete({ type: "complete" });
          } catch (error) {
            const isCancelled = entry.cancelled || error instanceof McpSignInCancelledError;
            const code = isCancelled
              ? "login_cancelled"
              : error instanceof EngineError
                ? error.code
                : "login_failed";
            stream.complete({
              type: "error",
              code,
              message: isCancelled ? "Sign-in cancelled" : errorMessage(error),
            });
          }
        })(),
      );

      return entry;
    });

    return { sessionId: managed.sessionId, server: options.serverName };
  }

  subscribe(
    storeKey: string,
    sessionId: string,
    onEvent: (event: McpOAuthEvent) => void,
  ): () => void {
    return this.#requireSession(storeKey, sessionId).stream.subscribe(onEvent);
  }

  submitInput(storeKey: string, sessionId: string, redirectUrl: string): void {
    const session = this.#requireSession(storeKey, sessionId);
    if (session.stream.terminal) {
      throw new EngineError(
        409,
        "mcp_oauth_session_closed",
        `MCP OAuth session ${sessionId} has ended`,
      );
    }
    try {
      session.raw.submitRedirectUrl(redirectUrl);
    } catch (error) {
      if (error instanceof McpOAuthSessionError) {
        switch (error.code) {
          case "session_closed":
            throw new EngineError(409, "mcp_oauth_session_closed", error.message);
          case "not_waiting":
            throw new EngineError(409, "mcp_oauth_not_waiting", error.message);
          case "invalid_redirect":
            throw new EngineError(400, "invalid_request", error.message);
        }
      }
      throw new EngineError(400, "invalid_request", errorMessage(error));
    }
  }

  cancel(storeKey: string, sessionId: string): void {
    const session = this.#requireSession(storeKey, sessionId);
    if (session.stream.terminal) return;
    cancelOAuthSession(session);
  }

  async cancelWhere(match: (storeKey: string) => boolean): Promise<void> {
    await this.#registry.cancelWhere((session) => match(session.storeKey), cancelOAuthSession);
  }

  close(): Promise<void> {
    return this.#registry.close(cancelOAuthSession);
  }

  #requireSession(storeKey: string, sessionId: string): ManagedOAuthSession {
    return this.#registry.require(
      sessionId,
      (session) => session.storeKey === storeKey,
      () =>
        new EngineError(
          404,
          "mcp_oauth_session_not_found",
          `Unknown MCP OAuth session ${sessionId}`,
        ),
    );
  }
}
