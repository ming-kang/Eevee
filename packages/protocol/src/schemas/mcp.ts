import {
  arr,
  bool,
  int,
  lit,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";

export const McpServerStatusSchema = oneOf([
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
export type McpServerStatusPayload = Static<typeof McpServerStatusSchema>;
export type McpServerStatus = McpServerStatusPayload;

export const MCP_EXPOSURES = ["deferred", "direct", "codemode", "hidden"] as const;

export const McpExposureSchema = oneOf(MCP_EXPOSURES);
export type McpExposure = Static<typeof McpExposureSchema>;

export const McpExposureInputSchema = oneOf([...MCP_EXPOSURES, "codemode-deferred"]);
export type McpExposureInput = Static<typeof McpExposureInputSchema>;

export const McpServerRolesSchema = obj({
  router: bool(),
  worker: bool(),
});
export type McpServerRoles = Static<typeof McpServerRolesSchema>;

export const McpServerRolesInputSchema = obj({
  router: opt(bool()),
  worker: opt(bool()),
});
export type McpServerRolesInput = Static<typeof McpServerRolesInputSchema>;

export const McpServerRolesPatchSchema = obj({
  router: opt(nullable(bool())),
  worker: opt(nullable(bool())),
});
export type McpServerRolesPatch = Static<typeof McpServerRolesPatchSchema>;

export const McpServerToolSummarySchema = obj({
  name: str(),
  description: opt(str()),
  exposure: McpExposureSchema,
});
export type McpServerToolSummary = Static<typeof McpServerToolSummarySchema>;

export const McpServerSnapshotSchema = obj({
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
  authRequired: opt(bool()),
  tools: opt(arr(McpServerToolSummarySchema)),
  recentLogs: opt(arr(str())),
  scope: opt(oneOf(["global", "project", "override"])),
});
export type McpServerSnapshotPayload = Static<typeof McpServerSnapshotSchema>;
export type McpServerSnapshot = McpServerSnapshotPayload;

export const McpOAuthConfigSchema = obj({
  clientId: opt(str()),
  clientSecret: opt(str()),
  callbackPort: opt(int({ minimum: 1, maximum: 65535 })),
  callbackUrl: opt(str()),
  scope: opt(str()),
  clientName: opt(str()),
  clientRegistration: opt(oneOf(["auto", "dcr", "cimd"])),
  authServerMetadataUrl: opt(str()),
});
export type McpOAuthConfigPayload = Static<typeof McpOAuthConfigSchema>;

export const McpOAuthConfigPatchSchema = obj({
  clientId: opt(nullable(str())),
  clientSecret: opt(nullable(str())),
  callbackPort: opt(nullable(int({ minimum: 1, maximum: 65535 }))),
  callbackUrl: opt(nullable(str())),
  scope: opt(nullable(str())),
  clientName: opt(nullable(str())),
  clientRegistration: opt(nullable(oneOf(["auto", "dcr", "cimd"]))),
  authServerMetadataUrl: opt(nullable(str())),
});
export type McpOAuthConfigPatch = Static<typeof McpOAuthConfigPatchSchema>;

const MCP_CONFIG_BASE_FIELDS = {
  description: opt(str()),
  enabled: opt(bool()),
  timeout: opt(num({ exclusiveMinimum: 0 })),
  exposure: opt(McpExposureInputSchema),
  toolExposure: opt(map(McpExposureInputSchema)),
  roles: opt(McpServerRolesInputSchema),
} as const;

export const McpStdioServerConfigSchema = obj({
  ...MCP_CONFIG_BASE_FIELDS,
  type: opt(lit("stdio")),
  command: str({ minLength: 1 }),
  args: opt(arr(str())),
  env: opt(map(str())),
  cwd: opt(str()),
});
export type McpStdioServerConfigPayload = Static<typeof McpStdioServerConfigSchema>;

export const McpHttpServerConfigSchema = obj({
  ...MCP_CONFIG_BASE_FIELDS,
  type: opt(oneOf(["http", "streamable-http"])),
  url: str({ minLength: 1 }),
  headers: opt(map(str())),
  oauth: opt(McpOAuthConfigSchema),
});
export type McpHttpServerConfigPayload = Static<typeof McpHttpServerConfigSchema>;

export const McpServerConfigSchema = union([McpStdioServerConfigSchema, McpHttpServerConfigSchema]);
export type McpServerConfigPayload = Static<typeof McpServerConfigSchema>;

export const McpServerOverrideSchema = obj({
  ...MCP_CONFIG_BASE_FIELDS,
});
export type McpServerOverridePayload = Static<typeof McpServerOverrideSchema>;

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

export const StartMcpOAuthResponseSchema = obj({
  sessionId: str({ minLength: 1 }),
  server: str({ minLength: 1 }),
});
export type StartMcpOAuthResponse = Static<typeof StartMcpOAuthResponseSchema>;

export const McpOAuthInputRequestSchema = obj({ redirectUrl: str({ minLength: 1 }) });
export type McpOAuthInputRequest = Static<typeof McpOAuthInputRequestSchema>;

export const McpOAuthEventSchema = union([
  obj({
    type: lit("auth_url"),
    url: str(),
    redirectUrl: str(),
    instructions: opt(str()),
  }),
  obj({ type: lit("progress"), message: str() }),
  obj({ type: lit("complete") }),
  obj({ type: lit("error"), code: str(), message: str() }),
]);
export type McpOAuthEvent = Static<typeof McpOAuthEventSchema>;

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

export const PatchMcpServerRequestSchema = obj({
  description: opt(nullable(str())),
  enabled: opt(bool()),
  timeout: opt(nullable(num({ exclusiveMinimum: 0 }))),
  exposure: opt(nullable(McpExposureInputSchema)),
  toolExposure: opt(nullable(map(nullable(McpExposureInputSchema)))),
  roles: opt(nullable(McpServerRolesPatchSchema)),
  type: opt(oneOf(["stdio", "http", "streamable-http"])),
  command: opt(nullable(str({ minLength: 1 }))),
  args: opt(nullable(arr(str()))),
  env: opt(nullable(map(nullable(str())))),
  cwd: opt(nullable(str())),
  url: opt(nullable(str({ minLength: 1 }))),
  headers: opt(nullable(map(nullable(str())))),
  oauth: opt(nullable(McpOAuthConfigPatchSchema)),
});
export type PatchMcpServerRequest = Static<typeof PatchMcpServerRequestSchema>;

export const ReconnectMcpRequestSchema = obj({ server: opt(str({ minLength: 1 })) });
export type ReconnectMcpRequest = Static<typeof ReconnectMcpRequestSchema>;

export const ReconnectMcpResponseSchema = obj({ status: arr(McpServerSnapshotSchema) });
export type ReconnectMcpResponse = Static<typeof ReconnectMcpResponseSchema>;
