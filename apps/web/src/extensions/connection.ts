import {
  deepEqualJson,
  formatValidationErrors,
  isMcpServerName,
  type McpServerConfigPayload,
  McpServerConfigSchema,
  REDACTED_SECRET,
  validateWithSchema,
} from "@eevee/protocol";
import type { Locale } from "../i18n.ts";
import {
  type EnvRow,
  envRowsFromRecord,
  projectEnvFromRows,
} from "../workbench/project-form/fields.ts";
import { type Labels, labels } from "./labels.ts";

export type Connection = {
  name: string;
  transport: "stdio" | "http";
  command: string;
  cwd: string;
  env: EnvRow[];
  url: string;
  headers: EnvRow[];
  description: string;
  start: boolean;
};

export const presets = [
  { name: "playwright", label: "Playwright", command: "npx -y @playwright/mcp@latest" },
  {
    name: "chrome-devtools",
    label: "Chrome DevTools",
    command: "npx -y chrome-devtools-mcp@latest",
  },
  { name: "context7", label: "Context7", url: "https://mcp.context7.com/mcp" },
  { name: "deepwiki", label: "DeepWiki", url: "https://mcp.deepwiki.com/mcp" },
  { name: "notion", label: "Notion", url: "https://mcp.notion.com/mcp" },
  { name: "linear", label: "Linear", url: "https://mcp.linear.app/mcp" },
];

function quotePart(part: string) {
  if (part && !/[\s"']/.test(part)) return part;
  if (!part.includes('"')) return `"${part}"`;
  return `'${part.replaceAll("'", `'"'"'`)}'`;
}

export function splitCommand(line: string, t: Labels) {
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
    } else current = (current ?? "") + char;
  }
  if (quote) throw new Error(t.unclosedQuote);
  if (current !== undefined) parts.push(current);
  return parts;
}

function commandLine(config: Extract<McpServerConfigPayload, { command: string }>) {
  return [config.command, ...(config.args ?? [])].map(quotePart).join(" ");
}

export function connection(name = "", config?: McpServerConfigPayload): Connection {
  const local = config && "command" in config ? config : undefined;
  const remote = config && "url" in config ? config : undefined;
  return {
    name,
    transport: local ? "stdio" : "http",
    command: local ? commandLine(local) : "",
    cwd: local?.cwd ?? "",
    env: envRowsFromRecord(local?.env),
    url: remote?.url ?? "",
    headers: envRowsFromRecord(remote?.headers),
    description: config?.description ?? "",
    start: config?.enabled !== false,
  };
}

export function connectionTarget(config: McpServerConfigPayload) {
  if ("command" in config) return commandLine(config);
  if (!URL.canParse(config.url)) return REDACTED_SECRET;
  const url = new URL(config.url);
  return url.origin + url.pathname + (url.search ? "?…" : "");
}

export function validateName(name: string, taken: readonly string[], t: Labels) {
  if (!name) throw new Error(t.required);
  if (!isMcpServerName(name) || name === "__proto__") throw new Error(t.invalidName);
  if (taken.includes(name)) throw new Error(`${name} · ${t.taken}`);
}

function headerMap(rows: EnvRow[], t: Labels) {
  const seen = new Set<string>();
  const entries: [string, string][] = [];
  for (const row of rows) {
    const name = row.name.trim();
    if (!name && !row.value) continue;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\n\r]/.test(row.value))
      throw new Error(t.invalidHeader);
    if (seen.has(name.toLowerCase())) throw new Error(`${name} · ${t.duplicateHeader}`);
    seen.add(name.toLowerCase());
    entries.push([name, row.value]);
  }
  return Object.fromEntries(entries);
}

export function validateConfig(input: unknown, t: Labels, previous?: McpServerConfigPayload) {
  if (
    input &&
    typeof input === "object" &&
    "url" in input &&
    typeof input.url === "string" &&
    (!URL.canParse(input.url) || !/^https?:\/\/\S+$/i.test(input.url))
  )
    throw new Error(t.invalidUrl);
  const result = validateWithSchema(McpServerConfigSchema, input);
  if (!result.ok) throw new Error(`${t.invalidConfig} ${formatValidationErrors(result.errors)}`);
  const config = result.value;
  const before = connection("", previous);
  if ("url" in config) {
    if (
      config.oauth?.clientSecret === REDACTED_SECRET &&
      !(previous && "url" in previous && previous.oauth?.clientSecret === REDACTED_SECRET)
    )
      throw new Error(t.needSecret);
    headerMap(envRowsFromRecord(config.headers), t);
  } else if (!config.command.trim()) throw new Error(t.commandRequired);
  const remote = "url" in config;
  const values = remote ? config.headers : config.env;
  const prior = remote ? before.headers : before.env;
  const key = (value: string) => (remote ? value.toLowerCase() : value);
  for (const [name, value] of Object.entries(values ?? {})) {
    if (
      value === REDACTED_SECRET &&
      !prior.some((row) => key(row.name) === key(name) && row.value === REDACTED_SECRET)
    )
      throw new Error(`${name} · ${t.needSecret}`);
  }
  return config;
}

export function buildConfig(form: Connection, locale: Locale, latest?: McpServerConfigPayload) {
  const t = labels[locale];
  const common = {
    ...(latest?.roles && { roles: latest.roles }),
    ...(latest?.exposure && { exposure: latest.exposure }),
    ...(latest?.toolExposure && { toolExposure: latest.toolExposure }),
    ...(!form.start && { enabled: false }),
    ...(latest?.timeout !== undefined && { timeout: latest.timeout }),
    ...(latest?.protocol && { protocol: latest.protocol }),
    ...(form.description.trim() && { description: form.description.trim() }),
  };
  if (form.transport === "http") {
    const remote = latest && "url" in latest ? latest : undefined;
    const headers = headerMap(form.headers, t);
    return validateConfig(
      {
        ...common,
        type: remote?.type ?? "http",
        url: form.url.trim(),
        ...(Object.keys(headers).length && { headers }),
        ...(remote?.oauth && { oauth: remote.oauth }),
      },
      t,
      latest,
    );
  }
  const [command, ...args] = splitCommand(form.command, t);
  if (!command) throw new Error(t.commandRequired);
  const variables = projectEnvFromRows(form.env, locale);
  if ("issue" in variables) throw new Error(variables.issue.message);
  return validateConfig(
    {
      ...common,
      type: "stdio",
      command,
      ...(args.length && { args }),
      ...(form.cwd.trim() && { cwd: form.cwd.trim() }),
      ...(Object.keys(variables.env).length && { env: variables.env }),
    },
    t,
    latest,
  );
}

export function connectionChanged(base: Connection, latest?: McpServerConfigPayload) {
  return !latest || !deepEqualJson(base, connection(base.name, latest));
}
