import { map } from "@earendil-works/pi-schema";
import { type McpServerEntry, parseMcpConfig, resolveEffectiveMcpServers } from "@eevee/mcp";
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

export type PrunedProjectMcpOverride = {
  readonly id: string;
  readonly previous: Record<string, McpServerEntryInput>;
  readonly next: Record<string, McpServerEntryInput> | undefined;
};

export function pruneOrphanProjectMcpOverrides(
  store: EngineStore,
  nextGlobalServers: Readonly<Record<string, unknown>>,
): PrunedProjectMcpOverride[] {
  const pruned: PrunedProjectMcpOverride[] = [];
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
      const next = Object.keys(nextProjectServers).length === 0 ? undefined : nextProjectServers;
      store.setProjectMcpServers(project.id, next ?? null);
      pruned.push({ id: project.id, previous: project.servers, next });
    }
  }
  return pruned;
}
