import { MCP_EXPOSURES, type McpServerEntryInput } from "@eevee/protocol";
import type { Translate } from "./i18n-core.ts";
import { type EnvRow, envRowsFromRecord, projectEnvFromRows } from "./project-env.ts";
import { type HeaderRow, headerRows, headerValues } from "./provider-form.ts";

export type McpTransport = "stdio" | "http";

export type McpFormState = {
  readonly transport: McpTransport;
  readonly command: string;
  readonly argsText: string;
  readonly cwd: string;
  readonly envRows: readonly EnvRow[];
  readonly url: string;
  readonly headers: readonly HeaderRow[];
  readonly exposure: string;
  readonly description: string;
  readonly enabled: boolean;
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
  "exposure",
  "description",
  "enabled",
]);

export function emptyMcpForm(): McpFormState {
  return {
    transport: "stdio",
    command: "",
    argsText: "",
    cwd: "",
    envRows: [],
    url: "",
    headers: [],
    exposure: "",
    description: "",
    enabled: true,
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
    command: typeof record.command === "string" ? record.command : "",
    argsText: Array.isArray(record.args)
      ? record.args.filter((arg): arg is string => typeof arg === "string").join("\n")
      : "",
    cwd: typeof record.cwd === "string" ? record.cwd : "",
    envRows: envRowsFromRecord(stringRecord(record.env)),
    url: typeof record.url === "string" ? record.url : "",
    headers: headerRows(stringRecord(record.headers)),
    exposure: typeof record.exposure === "string" ? record.exposure : "",
    description: typeof record.description === "string" ? record.description : "",
    enabled: record.enabled !== false,
    rest,
  };
}

export function mcpConfigFromForm(form: McpFormState, t: Translate): McpServerEntryInput {
  if (form.exposure && !MCP_EXPOSURES.includes(form.exposure as never))
    throw new Error(t("Invalid MCP server configuration."));
  const base: Record<string, unknown> = {
    ...form.rest,
    ...(form.description.trim() ? { description: form.description.trim() } : {}),
    ...(form.enabled ? {} : { enabled: false }),
    ...(form.exposure ? { exposure: form.exposure } : {}),
  };
  if (form.transport === "http") {
    const url = form.url.trim();
    if (!url) throw new Error(t("Server URL is required."));
    if (!URL.canParse(url)) throw new Error(t("Enter a valid server URL."));
    const headers = headerValues([...form.headers], t);
    return {
      ...base,
      type: "http",
      url,
      ...(Object.keys(headers).length ? { headers } : {}),
    } as McpServerEntryInput;
  }
  const command = form.command.trim();
  if (!command) throw new Error(t("Command is required."));
  const envResult = projectEnvFromRows([...form.envRows]);
  if ("issue" in envResult) throw new Error(t(envResult.issue.message, envResult.issue.params));
  const args = form.argsText
    .split("\n")
    .map((arg) => arg.trim())
    .filter(Boolean);
  return {
    ...base,
    type: "stdio",
    command,
    ...(args.length ? { args } : {}),
    ...(Object.keys(envResult.env).length ? { env: envResult.env } : {}),
    ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}),
  } as McpServerEntryInput;
}
