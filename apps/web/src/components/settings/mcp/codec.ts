import {
  DEFAULT_MCP_EXPOSURE,
  MCP_EXPOSURES,
  MCP_SERVER_NAME_RE,
  type McpExposure,
  type McpHttpServerConfigPayload,
  type McpOAuthConfigPayload,
  type McpServerConfigPayload,
  type McpServerEntryInput,
  type McpServerSnapshotPayload,
  type McpServerStatusPayload,
  type McpStdioServerConfigPayload,
  mcpConnectionFieldsMatch,
  normalizeMcpExposure,
  PutGlobalMcpConfigRequestSchema,
  PutMcpConfigRequestSchema,
  parseWithSchema,
} from "@eevee/protocol";
import { type LocaleKey, type TranslateFn, t } from "../../../lib/i18n.ts";
import { isRecord } from "../../../lib/object.ts";
import { type HeaderRow, headersToRows, rowsToEnvMap, rowsToHeaders } from "../header-rows.ts";

export {
  DEFAULT_MCP_EXPOSURE as DEFAULT_EXPOSURE,
  mcpConnectionFieldsMatch as connectionFieldsMatch,
  normalizeMcpExposure as normalizeExposure,
};

const EXPOSURE_LABEL_KEYS: Readonly<Record<McpExposure, LocaleKey>> = {
  codemode: "mcp.exposure.codemode",
  deferred: "mcp.exposure.deferred",
  direct: "mcp.exposure.direct",
  hidden: "mcp.exposure.hidden",
};

const EXPOSURE_DESC_KEYS: Readonly<Record<McpExposure, LocaleKey>> = {
  codemode: "mcp.exposure.codemodeDesc",
  deferred: "mcp.exposure.deferredDesc",
  direct: "mcp.exposure.directDesc",
  hidden: "mcp.exposure.hiddenDesc",
};

export function exposureLabelKey(exposure: McpExposure): LocaleKey {
  return EXPOSURE_LABEL_KEYS[exposure];
}

export function exposureDescKey(exposure: McpExposure): LocaleKey {
  return EXPOSURE_DESC_KEYS[exposure];
}

const EXPOSURE_PRIORITY: Readonly<Record<McpExposure, number>> = {
  codemode: 0,
  deferred: 1,
  direct: 2,
  hidden: 3,
};

export const MCP_EXPOSURE_ORDER: readonly McpExposure[] = [...MCP_EXPOSURES].sort(
  (a, b) => EXPOSURE_PRIORITY[a] - EXPOSURE_PRIORITY[b],
);

export type TransportKind = "stdio" | "http";
export type OAuthClientRegistration = "" | "auto" | "dcr" | "cimd";

export type ServerFormState = {
  readonly mode: "create" | "edit";
  readonly originalName?: string;
  readonly name: string;
  readonly transport: TransportKind;
  readonly enabled: boolean;
  readonly description: string;
  readonly command: string;
  readonly argsText: string;
  readonly cwd: string;
  readonly envRows: HeaderRow[];
  readonly url: string;
  readonly headerRows: HeaderRow[];
  readonly timeoutText: string;
  readonly exposure: McpExposure;
  readonly roleRouter: boolean;
  readonly roleWorker: boolean;
  readonly oauthClientId: string;
  readonly oauthClientSecret: string;
  readonly oauthScope: string;
  readonly oauthCallbackPort: string;
  readonly oauthCallbackUrl: string;
  readonly oauthClientName: string;
  readonly oauthClientRegistration: OAuthClientRegistration;
  readonly oauthAuthServerMetadataUrl: string;
  readonly oauthAdvancedOpen: boolean;
};

export type ServerLogsState = {
  readonly loading: boolean;
  readonly lines: readonly string[];
  readonly logPath?: string;
  readonly error?: string;
};

export function isStdioEntry(
  config: McpServerEntryInput | undefined,
): config is McpStdioServerConfigPayload {
  return config !== undefined && "command" in config;
}

export function isHttpEntry(
  config: McpServerEntryInput | undefined,
): config is McpHttpServerConfigPayload {
  return config !== undefined && "url" in config;
}

export function getExplicitToolExposure(
  config: McpServerEntryInput | undefined,
): Record<string, McpExposure> {
  if (!config?.toolExposure) return {};
  const out: Record<string, McpExposure> = {};
  for (const [tool, raw] of Object.entries(config.toolExposure)) {
    out[tool] = normalizeMcpExposure(raw);
  }
  return out;
}

export function statusMeta(
  status: McpServerStatusPayload,
  translate: TranslateFn = t,
): {
  readonly label: string;
  readonly stage: "done" | "working" | "queued" | "answer" | "blocked" | "idle";
  readonly tone?: "positive" | "warning" | "negative" | "info" | "muted";
} {
  switch (status) {
    case "connected":
      return { label: translate("mcp.status.connected"), stage: "done", tone: "positive" };
    case "connecting":
      return { label: translate("mcp.status.connecting"), stage: "working" };
    case "idle":
      return { label: translate("mcp.status.idle"), stage: "queued" };
    case "auth_required":
      return { label: translate("mcp.status.authRequired"), stage: "answer", tone: "warning" };
    case "degraded":
      return { label: translate("mcp.status.degraded"), stage: "answer", tone: "warning" };
    case "disconnected":
      return { label: translate("mcp.status.disconnected"), stage: "idle", tone: "warning" };
    case "failed":
      return { label: translate("mcp.status.failed"), stage: "blocked", tone: "negative" };
    case "disabled":
      return { label: translate("mcp.status.disabled"), stage: "idle", tone: "muted" };
    case "closed":
      return { label: translate("mcp.status.closed"), stage: "idle", tone: "muted" };
  }
}

export function scopeBadge(
  scope: McpServerSnapshotPayload["scope"],
  translate: TranslateFn = t,
): {
  readonly label: string;
  readonly tone?: "info" | "warning";
} | null {
  if (scope === "project") return { label: translate("mcp.scope.project"), tone: "info" };
  if (scope === "override") return { label: translate("mcp.scope.override"), tone: "warning" };
  if (scope === "global") return { label: translate("mcp.scope.global") };
  return null;
}

export function createBlankForm(): ServerFormState {
  return {
    mode: "create",
    name: "",
    transport: "stdio",
    enabled: true,
    description: "",
    command: "",
    argsText: "",
    cwd: "",
    envRows: [],
    url: "",
    headerRows: [],
    timeoutText: "",
    exposure: DEFAULT_MCP_EXPOSURE,
    roleRouter: true,
    roleWorker: true,
    oauthClientId: "",
    oauthClientSecret: "",
    oauthScope: "",
    oauthCallbackPort: "",
    oauthCallbackUrl: "",
    oauthClientName: "",
    oauthClientRegistration: "",
    oauthAuthServerMetadataUrl: "",
    oauthAdvancedOpen: false,
  };
}

export function formFromConfig(
  name: string,
  config: McpServerEntryInput | undefined,
  snapshot: McpServerSnapshotPayload | undefined,
): ServerFormState {
  const stdio = isStdioEntry(config) ? config : undefined;
  const http = isHttpEntry(config) ? config : undefined;
  const isHttp = http !== undefined || (stdio === undefined && snapshot?.transport === "http");
  const oauth = http?.oauth;

  return {
    mode: "edit",
    originalName: name,
    name,
    transport: isHttp ? "http" : "stdio",
    enabled: config?.enabled ?? snapshot?.enabled ?? true,
    description: config?.description ?? snapshot?.description ?? "",
    command: stdio?.command ?? "",
    argsText: (stdio?.args ?? []).join("\n"),
    cwd: stdio?.cwd ?? "",
    envRows: headersToRows(stdio?.env),
    url: http?.url ?? "",
    headerRows: headersToRows(http?.headers),
    timeoutText: config?.timeout !== undefined ? String(config.timeout) : "",
    exposure:
      config?.exposure !== undefined
        ? normalizeMcpExposure(config.exposure)
        : (snapshot?.exposure ?? DEFAULT_MCP_EXPOSURE),
    roleRouter: config?.roles?.router ?? snapshot?.roles?.router ?? true,
    roleWorker: config?.roles?.worker ?? snapshot?.roles?.worker ?? true,
    oauthClientId: oauth?.clientId ?? "",
    oauthClientSecret: oauth?.clientSecret ?? "",
    oauthScope: oauth?.scope ?? "",
    oauthCallbackPort: oauth?.callbackPort !== undefined ? String(oauth.callbackPort) : "",
    oauthCallbackUrl: oauth?.callbackUrl ?? "",
    oauthClientName: oauth?.clientName ?? "",
    oauthClientRegistration: oauth?.clientRegistration ?? "",
    oauthAuthServerMetadataUrl: oauth?.authServerMetadataUrl ?? "",
    oauthAdvancedOpen: oauth !== undefined && Object.keys(oauth).length > 0,
  };
}

export function validateServerName(rawName: string, translate: TranslateFn = t): string {
  const serverName = rawName.trim();
  if (!serverName) {
    throw new Error(translate("mcp.error.nameRequired"));
  }
  if (!MCP_SERVER_NAME_RE.test(serverName)) {
    throw new Error(translate("mcp.error.nameInvalid"));
  }
  return serverName;
}

export function buildConfigFromForm(
  form: ServerFormState,
  existingConfig: McpServerEntryInput | undefined,
  translate: TranslateFn = t,
): McpServerConfigPayload {
  const timeoutRaw = form.timeoutText.trim();
  let timeout: number | undefined;
  if (timeoutRaw !== "") {
    const parsed = Number(timeoutRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(translate("mcp.error.invalidTimeout"));
    }
    timeout = parsed;
  }

  const description = form.description.trim();
  const existingToolExposure = getExplicitToolExposure(existingConfig);
  const base = {
    enabled: form.enabled,
    ...(description ? { description } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    exposure: form.exposure,
    roles: {
      router: form.roleRouter,
      worker: form.roleWorker,
    },
    ...(Object.keys(existingToolExposure).length > 0 ? { toolExposure: existingToolExposure } : {}),
  };

  if (form.transport === "stdio") {
    const command = form.command.trim();
    if (!command) throw new Error(translate("mcp.error.missingCommand"));
    const args = form.argsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const cwd = form.cwd.trim();
    const env = rowsToEnvMap(form.envRows, translate("mcp.label.env"), translate);
    const config: McpStdioServerConfigPayload = {
      ...base,
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
    };
    return config;
  }

  const url = form.url.trim();
  if (!url) throw new Error(translate("mcp.error.missingUrl"));
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(translate("mcp.error.invalidUrl"));
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(translate("mcp.error.invalidUrlScheme"));
  }
  const headers = rowsToHeaders(form.headerRows, translate("mcp.label.headers"), translate);

  const oauth: McpOAuthConfigPayload = {};
  if (form.oauthClientId.trim()) oauth.clientId = form.oauthClientId.trim();
  if (form.oauthClientSecret.trim()) oauth.clientSecret = form.oauthClientSecret.trim();
  if (form.oauthScope.trim()) oauth.scope = form.oauthScope.trim();
  if (form.oauthCallbackPort.trim()) {
    const port = Number(form.oauthCallbackPort.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(translate("mcp.error.invalidCallbackPort"));
    }
    oauth.callbackPort = port;
  }
  if (form.oauthCallbackUrl.trim()) oauth.callbackUrl = form.oauthCallbackUrl.trim();
  if (form.oauthClientName.trim()) oauth.clientName = form.oauthClientName.trim();
  if (form.oauthClientRegistration !== "") {
    oauth.clientRegistration = form.oauthClientRegistration;
  }
  if (form.oauthAuthServerMetadataUrl.trim()) {
    oauth.authServerMetadataUrl = form.oauthAuthServerMetadataUrl.trim();
  }

  const config: McpHttpServerConfigPayload = {
    ...base,
    url,
    ...(headers ? { headers } : {}),
    ...(Object.keys(oauth).length > 0 ? { oauth } : {}),
  };
  return config;
}

export function targetSummary(config: McpServerEntryInput | undefined): string | undefined {
  if (isHttpEntry(config)) return config.url;
  if (isStdioEntry(config)) {
    const args = config.args ?? [];
    return args.length > 0 ? `${config.command} ${args.join(" ")}` : config.command;
  }
  return undefined;
}

export function parseImportJson(
  rawText: string,
  scope: "global",
  translate?: TranslateFn,
): Record<string, McpServerConfigPayload>;
export function parseImportJson(
  rawText: string,
  scope?: "project",
  translate?: TranslateFn,
): Record<string, McpServerEntryInput>;
export function parseImportJson(
  rawText: string,
  scope: "global" | "project",
  translate?: TranslateFn,
): Record<string, McpServerEntryInput>;
export function parseImportJson(
  rawText: string,
  scope: "global" | "project" = "project",
  translate: TranslateFn = t,
): Record<string, McpServerEntryInput> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      translate("mcp.error.jsonParse", { error: err instanceof Error ? err.message : String(err) }),
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(translate("mcp.error.jsonRootObject"));
  }
  const source = "mcpServers" in parsed ? parsed.mcpServers : parsed;
  if (!isRecord(source)) {
    throw new Error(translate("mcp.error.jsonMcpServersObject"));
  }
  for (const [name, entry] of Object.entries(source)) {
    if (!isRecord(entry)) {
      throw new Error(translate("mcp.error.jsonServerObject", { name }));
    }
  }
  if (scope === "global") {
    return parseWithSchema(PutGlobalMcpConfigRequestSchema, { servers: source }, "MCP config")
      .servers;
  }
  return parseWithSchema(PutMcpConfigRequestSchema, { servers: source }, "MCP config").servers;
}
