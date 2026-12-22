import {
  mcpNamespace,
  type McpHttpServerConfig as PiMcpHttpServerConfig,
  type McpStdioServerConfig as PiMcpStdioServerConfig,
  validateMcpServerConfig as validateSharedMcpServerConfig,
} from "@earendil-works/pi-mcp";
import {
  type ConfigValueFailure,
  errorMessage,
  isRecord,
  parseJsonc,
  resolveConfigRecordStrict,
} from "@eevee/agent";
import {
  DEFAULT_MCP_EXPOSURE,
  MCP_EXPOSURES,
  type McpExposure,
  type McpServerRolesInput,
  McpServerRolesInputSchema,
  type McpServerRoles as ProtocolMcpServerRoles,
  parseMcpExposure,
  validateWithSchema,
} from "@eevee/protocol";

export { DEFAULT_MCP_EXPOSURE, MCP_EXPOSURES, type McpExposure };
export type McpServerRoles = Readonly<McpServerRolesInput>;
export type ResolvedMcpServerRoles = Readonly<ProtocolMcpServerRoles>;

export interface McpStdioServerConfig extends PiMcpStdioServerConfig {
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
  roles?: McpServerRoles;
}

export interface McpHttpServerConfig extends PiMcpHttpServerConfig {
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
  roles?: McpServerRoles;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export function isMcpServerEnabledForRole(
  config: McpServerConfig,
  role: "router" | "worker",
): boolean {
  return config.roles?.[role] !== false;
}

export function resolveMcpServerRoles(config: McpServerConfig): ResolvedMcpServerRoles {
  return {
    router: isMcpServerEnabledForRole(config, "router"),
    worker: isMcpServerEnabledForRole(config, "worker"),
  };
}

export type McpServerEntry = {
  readonly name: string;
  readonly config: McpServerConfig;
};

type ParsedMcpConfig = {
  readonly servers: McpServerEntry[];
  readonly errors: string[];
};

export function conflictingMcpServer(name: string, names: Iterable<string>): string | undefined {
  const namespace = mcpNamespace(name);
  for (const other of names) {
    if (other !== name && mcpNamespace(other) === namespace) return other;
  }
  return undefined;
}

export function collectUniqueMcpNamespaces(entries: readonly McpServerEntry[]): {
  readonly entries: McpServerEntry[];
  readonly errors: string[];
} {
  const unique: McpServerEntry[] = [];
  const errors: string[] = [];
  const names = new Set<string>();
  const namespaces = new Map<string, string>();
  for (const entry of entries) {
    if (names.has(entry.name)) {
      errors.push(`duplicate MCP server "${entry.name}"`);
      continue;
    }
    names.add(entry.name);
    const namespace = mcpNamespace(entry.name);
    const conflicting = namespaces.get(namespace);
    if (conflicting !== undefined && conflicting !== entry.name) {
      errors.push(
        `server "${entry.name}" conflicts with "${conflicting}": both use namespace "${namespace}"`,
      );
      continue;
    }
    namespaces.set(namespace, entry.name);
    unique.push(entry);
  }
  return { entries: unique, errors };
}

export function assertUniqueMcpNamespaces(
  entries: readonly McpServerEntry[],
): readonly McpServerEntry[] {
  const { errors } = collectUniqueMcpNamespaces(entries);
  if (errors.length > 0) throw new Error(errors[0]);
  return entries;
}

function resolveExposureAlias(value: unknown): unknown {
  return parseMcpExposure(value) ?? value;
}

function resolveExposureAliases(value: Record<string, unknown>): Record<string, unknown> {
  const resolved: Record<string, unknown> = { ...value };
  if (resolved.exposure !== undefined) {
    resolved.exposure = resolveExposureAlias(resolved.exposure);
  }
  if (isRecord(resolved.toolExposure)) {
    resolved.toolExposure = Object.fromEntries(
      Object.entries(resolved.toolExposure).map(([tool, exposure]) => [
        tool,
        resolveExposureAlias(exposure),
      ]),
    );
  }
  return resolved;
}

function checkExposures(entry: Record<string, unknown>): string | undefined {
  const exposures = MCP_EXPOSURES.map((exposure) => `"${exposure}"`).join(", ");
  if (entry.exposure !== undefined && parseMcpExposure(entry.exposure) === undefined) {
    return `exposure must be one of ${exposures}`;
  }
  if (entry.toolExposure !== undefined) {
    if (!isRecord(entry.toolExposure)) return "toolExposure must map tool names to exposures";
    for (const [tool, exposure] of Object.entries(entry.toolExposure)) {
      if (parseMcpExposure(exposure) === undefined) {
        return `toolExposure "${tool}" must be one of ${exposures}`;
      }
    }
  }
  return undefined;
}

function checkRoles(entry: Record<string, unknown>): string | undefined {
  if (entry.roles === undefined) return undefined;
  const checked = validateWithSchema(McpServerRolesInputSchema, entry.roles);
  if (checked.ok) return undefined;
  const first = checked.errors[0];
  if (first === undefined || first.path === "") {
    return 'roles must be an object with optional boolean "router" and "worker" properties';
  }
  const key = first.path.slice(1).replace(/~1/g, "/").replace(/~0/g, "~");
  if (first.keyword === "additionalProperties") {
    return `roles has unknown key "${key}" (expected "router" or "worker")`;
  }
  return `roles.${key} must be a boolean`;
}

export function validateMcpServerEntry(name: string, raw: unknown): McpServerConfig | string {
  const prepared = isRecord(raw) ? resolveExposureAliases(raw) : raw;
  const result = validateSharedMcpServerConfig(name, prepared);
  if (result.kind === "invalid") return result.error;
  const exposureError = checkExposures(result.config);
  if (exposureError !== undefined) return `server "${name}": ${exposureError}`;
  const rolesError = checkRoles(result.config);
  if (rolesError !== undefined) return `server "${name}": ${rolesError}`;
  return result.config as McpServerConfig;
}

export function parseMcpConfig(input: string | Record<string, unknown>): ParsedMcpConfig {
  const errors: string[] = [];
  let parsed: unknown = input;
  if (typeof input === "string") {
    try {
      parsed = parseJsonc(input);
    } catch (error) {
      return {
        servers: [],
        errors: [`invalid MCP config JSON: ${errorMessage(error)}`],
      };
    }
  }

  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    return { servers: [], errors: ['expected an object with an "mcpServers" object'] };
  }

  const valid: McpServerEntry[] = [];
  for (const [name, raw] of Object.entries(parsed.mcpServers ?? {})) {
    const config = validateMcpServerEntry(name, raw);
    if (typeof config === "string") {
      errors.push(config);
      continue;
    }
    valid.push({ name, config });
  }
  const unique = collectUniqueMcpNamespaces(valid);
  errors.push(...unique.errors);
  return { servers: unique.entries, errors };
}

type CompiledToolExposures = readonly {
  readonly pattern: RegExp;
  readonly exposure: McpExposure;
}[];
const compiledExposureCache = new WeakMap<Record<string, McpExposure>, CompiledToolExposures>();

function toolPatternRegExp(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`);
}

function getWildcardExposures(overrides: Record<string, McpExposure>): CompiledToolExposures {
  let compiled = compiledExposureCache.get(overrides);
  if (compiled === undefined) {
    const list: { readonly pattern: RegExp; readonly exposure: McpExposure }[] = [];
    for (const [pattern, exposure] of Object.entries(overrides)) {
      if (pattern.includes("*")) {
        list.push({ pattern: toolPatternRegExp(pattern), exposure });
      }
    }
    compiled = list;
    compiledExposureCache.set(overrides, compiled);
  }
  return compiled;
}

export function getMcpToolExposure(config: McpServerConfig, toolName: string): McpExposure {
  const overrides = config.toolExposure;
  if (overrides !== undefined) {
    const exact = overrides[toolName];
    if (exact !== undefined) return exact;
    for (const { pattern, exposure } of getWildcardExposures(overrides)) {
      if (pattern.test(toolName)) return exposure;
    }
  }
  return config.exposure ?? DEFAULT_MCP_EXPOSURE;
}

function formatMcpResolutionError(kind: "env" | "header", failure: ConfigValueFailure): Error {
  if (failure.isCommand) {
    return new Error(`MCP ${kind} "${failure.key}" command produced no value: ${failure.raw}`);
  }
  if (failure.missingEnvVars.length > 0) {
    const suffix = failure.missingEnvVars.length === 1 ? "" : "s";
    return new Error(
      `MCP ${kind} "${failure.key}" references unresolved environment variable${suffix}: ${failure.missingEnvVars.join(", ")}`,
    );
  }
  return new Error(`MCP ${kind} "${failure.key}" could not be resolved`);
}

export function resolveServerEnv(
  env: Readonly<Record<string, string>> | undefined,
  baseEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> | undefined {
  return resolveConfigRecordStrict(env, baseEnv, {
    formatError: (failure) => formatMcpResolutionError("env", failure),
  });
}

export function resolveServerHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  baseEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> | undefined {
  return resolveConfigRecordStrict(headers, baseEnv, {
    formatError: (failure) => formatMcpResolutionError("header", failure),
  });
}
