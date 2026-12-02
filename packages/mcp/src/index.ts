export {
  assertUniqueMcpNamespaces,
  DEFAULT_MCP_EXPOSURE,
  getMcpToolExposure,
  isMcpServerEnabledForRole,
  type McpExposure,
  type McpHttpServerConfig,
  type McpOAuthConfig,
  type McpServerConfig,
  type McpServerEntry,
  type McpServerRoles,
  type McpStdioServerConfig,
  type ParsedMcpConfig,
  parseMcpConfig,
  type ResolvedMcpServerRoles,
  resolveMcpServerRoles,
  resolveServerEnv,
  resolveServerHeaders,
  validateMcpServerEntry,
} from "./config.ts";
export {
  type McpAuthProviderSource,
  McpServerConnection,
  type McpServerConnectionOptions,
} from "./connection.ts";
export {
  MCP_EXTENSION,
  MCP_SERVER_EXTENSION_PREFIX,
  type McpServerExtensionEntry,
  mcpServerExtensionName,
} from "./extension.ts";
export {
  DEFAULT_MCP_LOG_MAX_FILE_BYTES,
  DEFAULT_MCP_RING_BYTES,
  DEFAULT_MCP_RING_LINES,
  McpServerLog,
  type McpServerLogOptions,
} from "./log.ts";
export {
  type CreateEeveeMcpAuthProviderOptions,
  createEeveeMcpAuthProvider,
  MCP_AUTH_FILE,
  McpOAuthAuthorizationRequiredError,
  McpOAuthCredentialStore,
  type McpOAuthCredentialStoreOptions,
  type McpOAuthNotifyEvent,
  type McpOAuthSession,
  McpOAuthSessionError,
  type McpOAuthSessionErrorCode,
  type McpOAuthSignInEvent,
  type McpOAuthTokenSummary,
  McpRefreshLockBusyError,
  McpSignInCancelledError,
  mcpOAuthStoreKey,
  type OAuthChallenge,
  type StartMcpOAuthSignInOptions,
  startMcpOAuthSignIn,
  toMcpOAuthSettings,
} from "./oauth.ts";
export {
  isMcpOverrideEntry,
  isMcpServerOverride,
  mergeMcpServerOverride,
  normalizeMcpServerMap,
  type ResolvedEffectiveMcpServers,
  type ResolveEffectiveMcpServersOptions,
  resolveEffectiveMcpServers,
  synthesizeOfflineMcpSnapshots,
} from "./overrides.ts";
export {
  McpConnectionPool,
  type McpConnectionPoolOptions,
  type McpLease,
} from "./pool.ts";
export {
  type CreateMcpResourceToolsOptions,
  createMcpResourceTools,
  isMcpUiResource,
  LIST_MCP_RESOURCE_TEMPLATES_TOOL_NAME,
  LIST_MCP_RESOURCES_TOOL_NAME,
  type McpResourceHost,
  type McpResourceServerInfo,
  type McpResourceToolDetails,
  READ_MCP_RESOURCE_TOOL_NAME,
} from "./resources.ts";
export {
  buildMcpServerSnapshot,
  buildOfflineMcpSnapshot,
  type McpConnectionState,
  type McpServerSnapshot,
  type McpServerStatus,
  type McpServerToolSummary,
} from "./snapshot.ts";
export {
  type AdaptMcpToolsOptions,
  adaptMcpTools,
  type ConvertMcpResultOptions,
  convertMcpResult,
  createMcpResultSchema,
  type McpToolCaller,
  type McpToolDetails,
} from "./tools.ts";
export {
  DEFAULT_TIMEOUT_MS as DEFAULT_MCP_TIMEOUT_MS,
  type McpTransportFactory,
} from "./transport.ts";
export {
  type ConnectionKey,
  connectionKey,
  type HttpTransportSpec,
  type McpEnv,
  type McpScopeContext,
  resolveTransportSpec,
  type StdioTransportSpec,
  type TransportSpec,
} from "./transport-spec.ts";
export {
  type CreateMcpViewOptions,
  createMcpView,
  type McpRole,
  McpView,
  type McpViewOptions,
} from "./view.ts";
