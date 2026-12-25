import {
  mcpHttpServerProperties,
  mcpServerBaseProperties,
  mcpStdioServerProperties,
} from "@earendil-works/pi-mcp/config-schema";
import {
  arr,
  bool,
  int,
  map,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";

const McpServerStatusSchema = oneOf([
  "idle",
  "connecting",
  "connected",
  "auth_required",
  "degraded",
  "disconnected",
  "failed",
  "disabled",
  "closed",
]);
type McpServerStatusPayload = Static<typeof McpServerStatusSchema>;
export type McpServerStatus = McpServerStatusPayload;

export const MCP_EXPOSURES = ["direct", "deferred", "hidden"] as const;

export const McpExposureSchema = oneOf(MCP_EXPOSURES);
export type McpExposure = Static<typeof McpExposureSchema>;

const McpServerRolesSchema = obj({
  router: bool(),
  worker: bool(),
});
export type McpServerRoles = Static<typeof McpServerRolesSchema>;

export const McpServerRolesInputSchema = obj({
  router: opt(bool()),
  worker: opt(bool()),
});
export type McpServerRolesInput = Static<typeof McpServerRolesInputSchema>;

const McpServerToolSummarySchema = obj({
  name: str(),
  description: opt(str()),
  exposure: McpExposureSchema,
});
export type McpServerToolSummary = Static<typeof McpServerToolSummarySchema>;

const McpServerSnapshotSchema = obj({
  name: str({ minLength: 1 }),
  status: McpServerStatusSchema,
  enabled: bool(),
  description: opt(str()),
  instructions: opt(str()),
  toolCount: int({ minimum: 0 }),
  error: opt(str()),
  transport: opt(oneOf(["stdio", "http"])),
  roles: opt(McpServerRolesSchema),
  exposure: opt(McpExposureSchema),
  hasResources: opt(bool()),
  signedIn: opt(bool()),
  tools: opt(arr(McpServerToolSummarySchema)),
  recentLogs: opt(arr(str())),
  scope: opt(oneOf(["global", "project", "override"])),
});
export type McpServerSnapshotPayload = Static<typeof McpServerSnapshotSchema>;
export type McpServerSnapshot = McpServerSnapshotPayload;

const eeveeFields = {
  exposure: opt(McpExposureSchema),
  toolExposure: opt(map(McpExposureSchema)),
  roles: opt(McpServerRolesInputSchema),
} as const;

const McpStdioServerConfigSchema = obj({
  ...mcpStdioServerProperties,
  ...mcpServerBaseProperties,
  ...eeveeFields,
  command: str({ minLength: 1 }),
});

const McpHttpServerConfigSchema = obj({
  ...mcpHttpServerProperties,
  ...mcpServerBaseProperties,
  ...eeveeFields,
});

export const McpServerConfigSchema = union([McpStdioServerConfigSchema, McpHttpServerConfigSchema]);
export type McpServerConfigPayload = Static<typeof McpServerConfigSchema>;

const McpServerOverrideSchema = obj({
  ...mcpServerBaseProperties,
  ...eeveeFields,
});

export const McpServerEntryInputSchema = union([
  McpStdioServerConfigSchema,
  McpHttpServerConfigSchema,
  McpServerOverrideSchema,
]);
export type McpServerEntryInput = Static<typeof McpServerEntryInputSchema>;

export const McpStateResponseSchema = obj({
  servers: map(McpServerConfigSchema),
  status: arr(McpServerSnapshotSchema),
});
export type McpStateResponse = Static<typeof McpStateResponseSchema>;

export const McpLogsResponseSchema = obj({
  server: str(),
  lines: arr(str()),
  logPath: opt(str()),
});
export type McpLogsResponse = Static<typeof McpLogsResponseSchema>;

export const ProjectMcpStateResponseSchema = obj({
  globalServers: map(McpServerConfigSchema),
  projectServers: map(McpServerEntryInputSchema),
  effectiveServers: map(McpServerConfigSchema),
  status: arr(McpServerSnapshotSchema),
});
export type ProjectMcpStateResponse = Static<typeof ProjectMcpStateResponseSchema>;

export const PutGlobalMcpConfigRequestSchema = obj({
  servers: map(McpServerConfigSchema),
});
export type PutGlobalMcpConfigRequest = Static<typeof PutGlobalMcpConfigRequestSchema>;

export const UpsertGlobalMcpServerRequestSchema = obj({
  config: McpServerConfigSchema,
});
export type UpsertGlobalMcpServerRequest = Static<typeof UpsertGlobalMcpServerRequestSchema>;

export const PutMcpConfigRequestSchema = obj({
  servers: map(McpServerEntryInputSchema),
});
export type PutMcpConfigRequest = Static<typeof PutMcpConfigRequestSchema>;

export const UpsertMcpServerRequestSchema = obj({
  config: McpServerEntryInputSchema,
});
export type UpsertMcpServerRequest = Static<typeof UpsertMcpServerRequestSchema>;

export const ReconnectMcpRequestSchema = obj({ server: opt(str({ minLength: 1 })) });
export type ReconnectMcpRequest = Static<typeof ReconnectMcpRequestSchema>;

export const ReconnectMcpResponseSchema = obj({ status: arr(McpServerSnapshotSchema) });
export type ReconnectMcpResponse = Static<typeof ReconnectMcpResponseSchema>;
