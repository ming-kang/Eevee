import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { McpOAuthConfig } from "@earendil-works/pi-mcp";
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  listenForLoopbackSignIn,
  McpOAuthAuthorizationRequiredError,
  type McpOAuthServerStore,
  type McpOAuthSettings,
  type McpOAuthState,
  type OAuthChallenge,
  startMcpSignIn,
  waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { isEnoent, withFileLock, writeFileAtomic } from "@eevee/agent";
import { resolveServerEnv } from "./config.ts";
import { renderSignInPage } from "./sign-in-page.ts";
import type { ConnectionKey, HttpTransportSpec } from "./transport-spec.ts";

async function safeAuth<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof McpOAuthAuthorizationRequiredError) throw error;
    throw new Error("MCP OAuth authentication failed");
  }
}

class McpOAuthCredentialStore {
  readonly #directory: string;

  constructor(home: string) {
    this.#directory = join(home, "mcp-oauth");
  }

  forServer(spec: HttpTransportSpec): McpOAuthServerStore & { clear(): Promise<void> } {
    const path = join(this.#directory, `${spec.key}.json`);
    return {
      load: async () => {
        try {
          const state = JSON.parse(await readFile(path, "utf8")) as McpOAuthState | null;
          return state?.serverUrl === spec.entry.config.url ? state : undefined;
        } catch (error) {
          if (isEnoent(error)) return undefined;
          throw new Error("Could not read MCP OAuth credentials");
        }
      },
      save: async (state) => {
        await this.#ensureDirectory();
        await writeFileAtomic(path, JSON.stringify(state), 0o600);
      },
      withRefreshLock: async (fn) => {
        await this.#ensureDirectory();
        return withFileLock(path, fn);
      },
      clear: () => rm(path, { force: true }),
    };
  }

  async #ensureDirectory(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
  }
}

export function toOAuthSettings(
  oauth: McpOAuthConfig | undefined,
  env: Readonly<Record<string, string>>,
): McpOAuthSettings {
  const clientSecret =
    oauth?.clientSecret === undefined
      ? undefined
      : resolveServerEnv({ clientSecret: oauth.clientSecret }, env)?.clientSecret;
  return {
    clientName: oauth?.clientName ?? "Eevee",
    ...(oauth?.clientId === undefined ? {} : { clientId: oauth.clientId }),
    ...(clientSecret === undefined ? {} : { clientSecret }),
    ...(oauth?.callbackPort === undefined ? {} : { callbackPort: oauth.callbackPort }),
    ...(oauth?.callbackUrl === undefined ? {} : { callbackUrl: oauth.callbackUrl }),
    ...(oauth?.scope === undefined ? {} : { scope: oauth.scope }),
    ...(oauth?.clientRegistration === undefined
      ? {}
      : { clientRegistration: oauth.clientRegistration }),
    ...(oauth?.authServerMetadataUrl === undefined
      ? {}
      : { authServerMetadataUrl: new URL(oauth.authServerMetadataUrl) }),
  };
}

type SignInInteraction = {
  readonly signal: AbortSignal;
  readonly open: (url: string) => void;
  readonly prompt: (signal: AbortSignal) => Promise<string>;
};

export class McpOAuth {
  readonly #credentials: McpOAuthCredentialStore;
  readonly #challenges = new Map<string, OAuthChallenge>();
  readonly #signingIn = new Set<string>();
  readonly #authorized = new Set<ConnectionKey>();

  constructor(home: string) {
    this.#credentials = new McpOAuthCredentialStore(home);
  }

  isAuthorized(key: ConnectionKey): boolean {
    return this.#authorized.has(key);
  }

  authProvider(spec: HttpTransportSpec) {
    const { token, onUnauthorized } = createMcpAuthProvider({
      ...this.#clientBase(spec),
      settings: () => toOAuthSettings(spec.entry.config.oauth, spec.env),
      onChallenge: (challenge) => this.#challenges.set(spec.key, challenge),
    });
    return {
      token: async () => {
        const value = await safeAuth(token);
        if (value === undefined) this.#authorized.delete(spec.key);
        else this.#authorized.add(spec.key);
        return value;
      },
      onUnauthorized:
        onUnauthorized === undefined
          ? undefined
          : (context: Parameters<typeof onUnauthorized>[0]) =>
              safeAuth(() => onUnauthorized(context)),
    };
  }

  async signIn(spec: HttpTransportSpec, interaction: SignInInteraction): Promise<void> {
    if (this.#signingIn.has(spec.key)) throw new Error("MCP sign-in is already in progress");
    this.#signingIn.add(spec.key);
    try {
      const client = {
        ...this.#clientBase(spec),
        settings: toOAuthSettings(spec.entry.config.oauth, spec.env),
      };
      const { callback, redirectUrl } = await listenForLoopbackSignIn({
        ...client,
        renderPage: renderSignInPage,
      });
      try {
        const options = {
          ...client,
          redirectUrl,
          challenge: this.#challenges.get(spec.key),
          signal: interaction.signal,
        };
        const authorization = await startMcpSignIn(options);
        if (authorization.kind === "redirect") {
          const response = waitForLoopbackSignIn({
            callback,
            authorization,
            signal: interaction.signal,
            promptForRedirectUrl: interaction.prompt,
          });
          interaction.open(authorization.authorizationUrl);
          await completeMcpSignIn({ ...options, authorization, response: await response });
        }
        this.#challenges.delete(spec.key);
      } finally {
        await callback.close();
      }
    } finally {
      this.#signingIn.delete(spec.key);
    }
  }

  async signOut(spec: HttpTransportSpec): Promise<void> {
    if (this.#signingIn.has(spec.key)) throw new Error("MCP sign-in is already in progress");
    const store = this.#credentials.forServer(spec);
    await store.withRefreshLock(() => store.clear());
    this.#challenges.delete(spec.key);
    this.#authorized.delete(spec.key);
  }

  #clientBase(spec: HttpTransportSpec) {
    return {
      serverUrl: spec.entry.config.url,
      clientName: "Eevee",
      store: this.#credentials.forServer(spec),
    };
  }
}
