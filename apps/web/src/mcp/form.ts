import {
  DEFAULT_MCP_EXPOSURE,
  isMcpServerName,
  type McpExposure,
  type McpServerEntryInput,
  type McpServerRoles,
} from "@eevee/protocol";
import { FieldErrors } from "../form-errors.ts";
import type { LocaleKey, Translate } from "../i18n-core.ts";
import { type EnvRow, envRowsFromRecord, projectEnvFromRows } from "../project-env.ts";
import { type HeaderRow, headerRows, headerValues } from "../provider-form.ts";

type McpTransport = "stdio" | "http";

export type McpFormState = {
  readonly transport: McpTransport;
  readonly commandLine: string;
  readonly cwd: string;
  readonly envRows: readonly EnvRow[];
  readonly url: string;
  readonly headers: readonly HeaderRow[];
  readonly description: string;
  readonly rest: Readonly<Record<string, unknown>>;
};

const knownKeys = new Set([
  "type",
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "description",
]);

export function splitCommandLine(line: string): string[] {
  const parts: string[] = [];
  let current: string | undefined;
  let quote: string | undefined;
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      current ??= "";
    } else if (/\s/.test(char)) {
      if (current !== undefined) parts.push(current);
      current = undefined;
    } else {
      current = (current ?? "") + char;
    }
  }
  if (current !== undefined) parts.push(current);
  return parts;
}

export function joinCommandLine(parts: readonly string[]): string {
  return parts
    .map((part) =>
      part && !/[\s"']/.test(part) ? part : part.includes('"') ? `'${part}'` : `"${part}"`,
    )
    .join(" ");
}

export function emptyMcpForm(): McpFormState {
  return {
    transport: "stdio",
    commandLine: "",
    cwd: "",
    envRows: [],
    url: "",
    headers: [],
    description: "",
    rest: {},
  };
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  );
  return Object.fromEntries(entries);
}

export function mcpFormFromConfig(config?: McpServerEntryInput): McpFormState {
  if (!config) return emptyMcpForm();
  const record = config as Record<string, unknown>;
  const transport: McpTransport =
    typeof record.command === "string"
      ? "stdio"
      : typeof record.url === "string" ||
          record.type === "http" ||
          record.type === "streamable-http"
        ? "http"
        : "stdio";
  const rest = Object.fromEntries(Object.entries(record).filter(([key]) => !knownKeys.has(key)));
  return {
    transport,
    commandLine:
      typeof record.command === "string"
        ? joinCommandLine([
            record.command,
            ...(Array.isArray(record.args)
              ? record.args.filter((arg): arg is string => typeof arg === "string")
              : []),
          ])
        : "",
    cwd: typeof record.cwd === "string" ? record.cwd : "",
    envRows: envRowsFromRecord(stringRecord(record.env)),
    url: typeof record.url === "string" ? record.url : "",
    headers: headerRows(stringRecord(record.headers)),
    description: typeof record.description === "string" ? record.description : "",
    rest,
  };
}

export function mcpConfigFromForm(form: McpFormState, t: Translate): McpServerEntryInput {
  const base: Record<string, unknown> = {
    ...form.rest,
    ...(form.description.trim() ? { description: form.description.trim() } : {}),
  };
  if (form.transport === "http") {
    const url = form.url.trim();
    if (!url) throw new FieldErrors({ url: t("Server URL is required.") });
    if (!URL.canParse(url)) throw new FieldErrors({ url: t("Enter a valid server URL.") });
    const headers = headerValues([...form.headers], t);
    return {
      ...base,
      type: "http",
      url,
      ...(Object.keys(headers).length ? { headers } : {}),
    } as McpServerEntryInput;
  }
  const [command, ...args] = splitCommandLine(form.commandLine);
  if (!command) throw new FieldErrors({ command: t("Command is required.") });
  const envResult = projectEnvFromRows([...form.envRows]);
  if ("issue" in envResult)
    throw new FieldErrors({ env: t(envResult.issue.message, envResult.issue.params) });
  return {
    ...base,
    type: "stdio",
    command,
    ...(args.length ? { args } : {}),
    ...(Object.keys(envResult.env).length ? { env: envResult.env } : {}),
    ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
  } as McpServerEntryInput;
}

type McpRole = keyof McpServerRoles;

export const roleEnabled = (config: McpServerEntryInput, role: McpRole) =>
  config.roles?.[role] !== false;

export function withEnabled(config: McpServerEntryInput, enabled: boolean): McpServerEntryInput {
  const { enabled: _, ...rest } = config;
  return enabled ? rest : { ...rest, enabled: false };
}

export function withServerExposure(
  config: McpServerEntryInput,
  exposure: McpExposure,
): McpServerEntryInput {
  const { exposure: _, ...rest } = config;
  return exposure === DEFAULT_MCP_EXPOSURE ? rest : { ...rest, exposure };
}

export function withToolExposure(
  config: McpServerEntryInput,
  tool: string,
  exposure: McpExposure,
): McpServerEntryInput {
  const { toolExposure, ...rest } = config;
  const next = { ...toolExposure, [tool]: exposure };
  const patterned = Object.keys(next).some((key) => key.includes("*"));
  if (!patterned && exposure === (config.exposure ?? DEFAULT_MCP_EXPOSURE)) delete next[tool];
  return Object.keys(next).length ? { ...rest, toolExposure: next } : rest;
}

export function withRole(
  config: McpServerEntryInput,
  role: McpRole,
  enabled: boolean,
): McpServerEntryInput {
  const { roles, ...rest } = config;
  const next = { ...roles, [role]: enabled ? undefined : false };
  const kept = Object.fromEntries(Object.entries(next).filter(([, value]) => value === false));
  return Object.keys(kept).length ? { ...rest, roles: kept } : rest;
}

const IMPORTED_KEYS = new Set([
  ...knownKeys,
  "description",
  "enabled",
  "timeout",
  "exposure",
  "toolExposure",
  "roles",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function importedEntry(value: Record<string, unknown>): Record<string, unknown> {
  const entry = Object.fromEntries(Object.entries(value).filter(([key]) => IMPORTED_KEYS.has(key)));
  if (typeof value.serverUrl === "string" && entry.url === undefined) entry.url = value.serverUrl;
  if (value.disabled === true) entry.enabled = false;
  return entry;
}

export function mcpNameIssue(name: string, taken: readonly string[]): LocaleKey | undefined {
  if (!name) return "Server name is required.";
  if (!isMcpServerName(name)) return "Use only letters, digits, hyphens and underscores.";
  if (taken.includes(name))
    return "This name is already used by another server. Choose another name.";
  return undefined;
}

export function parseMcpServersJson(text: string, t: Translate): Record<string, unknown> {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new FieldErrors({ json: t("Invalid JSON.") });
  }
  const servers = isRecord(root)
    ? isRecord(root.mcpServers)
      ? root.mcpServers
      : isRecord(root.servers)
        ? root.servers
        : root
    : {};
  const entries = Object.entries(servers).filter(
    (entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]),
  );
  if (!entries.length) throw new FieldErrors({ json: t("No servers found in JSON.") });
  return Object.fromEntries(entries.map(([name, value]) => [name, importedEntry(value)]));
}
