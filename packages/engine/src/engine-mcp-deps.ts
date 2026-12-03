import type { McpView } from "@eevee/mcp";
import type { ProjectSummary } from "@eevee/protocol";
import { collectReferencedOAuthKeys, type OAuthCredentialRef } from "./mcp-config.ts";
import type { McpOAuthSessionManager } from "./mcp-oauth-sessions.ts";
import type { EngineMcpRuntime } from "./mcp-runtime.ts";
import type { EngineProjectSnapshot } from "./project-config-source.ts";
import type { KeyedSerialQueue } from "./serial-queue.ts";
import type { EngineStore } from "./store.ts";

export type EngineMcpDeps = {
  readonly store: EngineStore;
  readonly runtime: EngineMcpRuntime;
  readonly oauthSessions: McpOAuthSessionManager;
  readonly mutationQueue: KeyedSerialQueue;
  readonly assertOpen: () => void;
  readonly isClosed: () => boolean;
  readonly requireProject: (projectId: string) => ProjectSummary;
  readonly findProject: (projectId: string) => ProjectSummary | undefined;
  readonly openProject: (projectId: string) => Promise<unknown>;
  readonly projectView: (projectId: string) => McpView | undefined;
  readonly projectSnapshot: (projectId: string) => EngineProjectSnapshot;
  readonly configApplied: (projectId?: string) => Promise<void>;
};

export async function cancelUnreferencedOAuthSessions(
  deps: Pick<EngineMcpDeps, "store" | "oauthSessions">,
): Promise<ReadonlyMap<string, OAuthCredentialRef>> {
  const referenced = collectReferencedOAuthKeys(deps.store);
  await deps.oauthSessions.cancelWhere((storeKey) => !referenced.has(storeKey));
  return referenced;
}

export async function releaseUnreferencedOAuth(
  deps: Pick<EngineMcpDeps, "store" | "runtime" | "oauthSessions">,
  previous: ReadonlyMap<string, OAuthCredentialRef>,
): Promise<void> {
  const referenced = await cancelUnreferencedOAuthSessions(deps);
  for (const [storeKey, credential] of previous) {
    if (!referenced.has(storeKey)) {
      await deps.runtime.oauthStore.remove(credential.name, credential.url);
    }
  }
}
