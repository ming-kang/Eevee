import { createHash } from "node:crypto";
import { getConfigValueEnvVarNames, isCommandConfigValue } from "@eevee/agent";
import type {
  McpHttpServerConfig,
  McpServerConfig,
  McpServerEntry,
  McpStdioServerConfig,
} from "./config.ts";
import { mcpOAuthStoreKey } from "./oauth.ts";
import { definedEnv } from "./transport.ts";

export type ConnectionKey = string;
export type McpEnv = Readonly<Record<string, string | undefined>>;

export type McpScopeContext = {
  readonly scope: string;
  readonly cwd: string;
  readonly env: McpEnv;
  readonly roots?: readonly string[];
  readonly logPath?: string;
};

type TransportSpecBase<Config extends McpServerConfig> = {
  readonly key: ConnectionKey;
  readonly entry: { readonly name: string; readonly config: Config };
};

export type StdioTransportSpec = TransportSpecBase<McpStdioServerConfig> & {
  readonly transport: "stdio";
  readonly scope: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly roots?: readonly string[];
  readonly logPath?: string;
};

export type HttpTransportSpec = TransportSpecBase<McpHttpServerConfig> & {
  readonly transport: "http";
  readonly env: Readonly<Record<string, string>>;
  readonly oauthStoreKey: string;
};

export type TransportSpec = StdioTransportSpec | HttpTransportSpec;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${fields.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function connectionKey(identity: unknown): ConnectionKey {
  return createHash("sha256").update(canonicalJson(identity)).digest("hex");
}

function transportConfig(config: McpServerConfig): McpServerConfig {
  const {
    enabled: _enabled,
    description: _description,
    timeout: _timeout,
    exposure: _exposure,
    toolExposure: _toolExposure,
    roles: _roles,
    ...transport
  } = config;
  return transport;
}

export function scopedLogPath(
  config: McpServerConfig,
  context: McpScopeContext,
): string | undefined {
  return "url" in config ? undefined : context.logPath;
}

function referencedEnv(values: readonly string[], env: McpEnv): Record<string, string> {
  if (values.some(isCommandConfigValue)) return definedEnv(env);
  const referenced: Record<string, string> = {};
  for (const name of values.flatMap(getConfigValueEnvVarNames)) {
    const value = env[name];
    if (value !== undefined) referenced[name] = value;
  }
  return referenced;
}

export function resolveTransportSpec(
  server: McpServerEntry,
  context: McpScopeContext,
): TransportSpec {
  const config = transportConfig(server.config);
  if ("url" in config) {
    const configValues = [
      ...Object.values(config.headers ?? {}),
      ...(config.oauth?.clientSecret === undefined ? [] : [config.oauth.clientSecret]),
    ];
    const identity = {
      transport: "http",
      entry: { name: server.name, config },
      env: referencedEnv(configValues, context.env),
    } as const;
    return {
      ...identity,
      key: connectionKey(identity),
      oauthStoreKey: mcpOAuthStoreKey(server.name, config.url),
    };
  }
  const identity = {
    transport: "stdio",
    scope: context.scope,
    entry: { name: server.name, config },
    cwd: context.cwd,
    env: definedEnv(context.env),
  } as const;
  return {
    ...identity,
    key: connectionKey(identity),
    ...(context.roots === undefined ? {} : { roots: context.roots }),
    ...(context.logPath === undefined ? {} : { logPath: context.logPath }),
  };
}
