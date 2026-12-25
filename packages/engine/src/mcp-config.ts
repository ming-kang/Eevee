import { isMcpServerOverride } from "@earendil-works/pi-mcp";
import { map } from "@earendil-works/pi-schema";
import { type McpServerEntry, parseMcpConfig, resolveEffectiveMcpServers } from "@eevee/mcp";
import {
  type McpServerConfigPayload,
  McpServerConfigSchema,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type ProjectId,
  parseWithSchema,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import type { EngineStore } from "./store.ts";

export const KV_MCP_SERVERS = "mcp_servers";

export const McpServersMapSchema = map(McpServerConfigSchema);
const McpServerEntryMapSchema = map(McpServerEntryInputSchema);

export function invalidMcpConfig(errors: readonly string[]): EngineError {
  const detail = errors.join("; ");
  return new EngineError("mcp_config_invalid", `Invalid MCP server configuration: ${detail}`, {
    detail,
  });
}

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
    throw invalidMcpConfig(resolved.errors);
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

export function projectMcpEntries(store: EngineStore, projectId: ProjectId): McpServerEntry[] {
  return resolveEffectiveProjectMcp(
    getMcpServersRecord(store),
    store.getProjectMcpServers(projectId) ?? {},
  ).entries;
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
      if (isMcpServerOverride(raw) && !Object.hasOwn(nextGlobalServers, name)) {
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
