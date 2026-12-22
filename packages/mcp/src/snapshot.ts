import type {
  McpServerStatus,
  McpServerToolSummary as ProtocolMcpServerToolSummary,
} from "@eevee/protocol";
import {
  DEFAULT_MCP_EXPOSURE,
  getMcpToolExposure,
  type McpExposure,
  type McpServerEntry,
  type ResolvedMcpServerRoles,
  resolveMcpServerRoles,
} from "./config.ts";

export type { McpServerStatus };
export type McpServerToolSummary = Readonly<ProtocolMcpServerToolSummary>;

export type McpServerSnapshot = {
  readonly name: string;
  readonly status: McpServerStatus;
  readonly enabled: boolean;
  readonly description?: string;
  readonly instructions?: string;
  readonly toolCount: number;
  readonly error?: string;
  readonly transport: "stdio" | "http";
  readonly roles: ResolvedMcpServerRoles;
  readonly exposure: McpExposure;
  readonly hasResources: boolean;
  readonly signedIn?: boolean;
  readonly tools?: readonly McpServerToolSummary[];
  readonly recentLogs?: readonly string[];
};

export function buildOfflineMcpSnapshot(entry: McpServerEntry): McpServerSnapshot {
  const enabled = entry.config.enabled !== false;
  return {
    name: entry.name,
    status: enabled ? "idle" : "disabled",
    enabled,
    ...(entry.config.description === undefined ? {} : { description: entry.config.description }),
    toolCount: 0,
    transport: "url" in entry.config ? "http" : "stdio",
    roles: resolveMcpServerRoles(entry.config),
    exposure: entry.config.exposure ?? DEFAULT_MCP_EXPOSURE,
    hasResources: false,
  };
}

type McpConnectionState = {
  readonly status: McpServerStatus;
  readonly tools: readonly { readonly name: string; readonly description?: string }[];
  readonly instructions?: string;
  readonly error?: string;
  readonly hasResources: boolean;
  readonly signedIn?: boolean;
};

export function buildMcpServerSnapshot(
  entry: McpServerEntry,
  connection: McpConnectionState | undefined,
  recentLogs: readonly string[] = [],
): McpServerSnapshot {
  const base = buildOfflineMcpSnapshot(entry);
  const logs = recentLogs.length > 0 ? { recentLogs } : {};
  if (connection === undefined) return { ...base, ...logs };
  const { status, tools, instructions, error } = connection;
  return {
    ...base,
    status,
    ...(instructions === undefined ? {} : { instructions }),
    toolCount: tools.length,
    ...(error === undefined ? {} : { error }),
    hasResources: connection.hasResources,
    ...(connection.signedIn ? { signedIn: true } : {}),
    ...(tools.length > 0 || status === "connected" || status === "degraded"
      ? {
          tools: tools.map((tool) => ({
            name: tool.name,
            ...(tool.description === undefined ? {} : { description: tool.description }),
            exposure: getMcpToolExposure(entry.config, tool.name),
          })),
        }
      : {}),
    ...logs,
  };
}
