import { map } from "@earendil-works/pi-schema";
import { isRecord } from "@eevee/agent";
import {
  type McpServerEntry,
  mcpOAuthStoreKey,
  parseMcpConfig,
  resolveEffectiveMcpServers,
} from "@eevee/mcp";
import {
  isMcpOverrideEntry,
  type McpServerConfigPayload,
  McpServerConfigSchema,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  parseWithSchema,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import type { EngineStore } from "./store.ts";

export const KV_MCP_SERVERS = "mcp_servers";

export const McpServersMapSchema = map(McpServerConfigSchema);
const McpServerEntryMapSchema = map(McpServerEntryInputSchema);

export type OAuthCredentialRef = {
  readonly name: string;
  readonly url: string;
};

export function getMcpServersRecord(store: EngineStore): Record<string, McpServerConfigPayload> {
  return store.getKvParsed(KV_MCP_SERVERS, McpServersMapSchema) ?? {};
}

export function globalMcpEntries(store: EngineStore): McpServerEntry[] {
  return parseMcpConfig({ mcpServers: getMcpServersRecord(store) }).servers;
}

export function resolveEffectiveProjectMcp(
  globalServers: Readonly<Record<string, unknown>>,
  projectServers: Readonly<Record<string, unknown>>,
  strict = false,
): {
  readonly entries: McpServerEntry[];
  readonly effectiveServers: Record<string, McpServerConfigPayload>;
  readonly normalizedProjectServers: Record<string, McpServerEntryInput>;
} {
  const resolved = resolveEffectiveMcpServers(globalServers, projectServers);
  if (strict && resolved.errors.length > 0) {
    throw new EngineError(400, "invalid_mcp_config", resolved.errors.join("; "));
  }
  return {
    entries: resolved.entries,
    effectiveServers: parseWithSchema(
      McpServersMapSchema,
      resolved.effectiveServers,
      "effective MCP servers",
    ),
    normalizedProjectServers: parseWithSchema(
      McpServerEntryMapSchema,
      resolved.normalizedProjectServers,
      "normalized project MCP servers",
    ),
  };
}

export function projectMcpEntries(store: EngineStore, projectId: string): McpServerEntry[] {
  return resolveEffectiveProjectMcp(
    getMcpServersRecord(store),
    store.getProjectMcpServers(projectId) ?? {},
  ).entries;
}

function httpUrlOfMcpRecord(raw: unknown): string | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.url !== "string" || !URL.canParse(raw.url)) return undefined;
  if (raw.type !== undefined && raw.type !== "http" && raw.type !== "streamable-http") {
    return undefined;
  }
  return raw.url;
}

export function collectReferencedOAuthKeys(store: EngineStore): Map<string, OAuthCredentialRef> {
  const keys = new Map<string, OAuthCredentialRef>();
  const addFromMap = (servers: Readonly<Record<string, unknown>>) => {
    for (const [name, raw] of Object.entries(servers)) {
      const url = httpUrlOfMcpRecord(raw);
      if (url !== undefined) keys.set(mcpOAuthStoreKey(name, url), { name, url });
    }
  };
  const globalServers = getMcpServersRecord(store);
  addFromMap(globalServers);
  for (const project of store.listProjectMcpEntries()) {
    if (project.servers !== undefined) {
      addFromMap(resolveEffectiveProjectMcp(globalServers, project.servers).effectiveServers);
    }
  }
  return keys;
}

export function pruneOrphanProjectMcpOverrides(
  store: EngineStore,
  nextGlobalServers: Readonly<Record<string, unknown>>,
): void {
  for (const project of store.listProjectMcpEntries()) {
    if (project.servers === undefined) continue;
    let changed = false;
    const nextProjectServers: Record<string, McpServerEntryInput> = {};
    for (const [name, raw] of Object.entries(project.servers)) {
      if (isMcpOverrideEntry(raw) && !Object.hasOwn(nextGlobalServers, name)) {
        changed = true;
        continue;
      }
      nextProjectServers[name] = raw;
    }
    if (changed) {
      store.setProjectMcpServers(
        project.id,
        Object.keys(nextProjectServers).length === 0 ? null : nextProjectServers,
      );
    }
  }
}
