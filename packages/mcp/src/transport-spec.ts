import { createHash } from "node:crypto";
import { canonicalJson, getConfigValueEnvVarNames, isCommandConfigValue } from "@eevee/agent";
import type {
  McpHttpServerConfig,
  McpServerConfig,
  McpServerEntry,
  McpStdioServerConfig,
} from "./config.ts";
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

type StdioTransportSpec = TransportSpecBase<McpStdioServerConfig> & {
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
};

export type TransportSpec = StdioTransportSpec | HttpTransportSpec;

export type PreparedEnvSnapshot = {
  readonly env: Readonly<Record<string, string>>;
  readonly canonical: string;
};

export function prepareEnvSnapshot(env: McpEnv): PreparedEnvSnapshot {
  const clean = definedEnv(env);
  return { env: clean, canonical: canonicalJson(clean) };
}

function connectionKey(
  identity: unknown,
  precomputed?: ReadonlyMap<object, string>,
): ConnectionKey {
  return createHash("sha256").update(canonicalJson(identity, precomputed)).digest("hex");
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
  preparedEnv?: PreparedEnvSnapshot,
): TransportSpec {
  const config = transportConfig(server.config);
  if ("url" in server.config) {
    const httpConfig = config as McpHttpServerConfig;
    const configValues = [
      ...Object.values(httpConfig.headers ?? {}),
      ...(httpConfig.oauth?.clientSecret === undefined ? [] : [httpConfig.oauth.clientSecret]),
    ];
    const usesCommand = configValues.some(isCommandConfigValue);
    const env =
      usesCommand && preparedEnv !== undefined
        ? preparedEnv.env
        : referencedEnv(configValues, context.env);
    const identity = {
      transport: "http",
      entry: { name: server.name, config: httpConfig },
      env,
    } as const;
    const precomputed =
      usesCommand && preparedEnv !== undefined
        ? new Map<object, string>([[preparedEnv.env, preparedEnv.canonical]])
        : undefined;
    return {
      ...identity,
      entry: { name: server.name, config: server.config },
      key: connectionKey(identity, precomputed),
    };
  }
  const env = preparedEnv !== undefined ? preparedEnv.env : definedEnv(context.env);
  const identity = {
    transport: "stdio",
    scope: context.scope,
    entry: { name: server.name, config },
    cwd: context.cwd,
    env,
  } as const;
  const precomputed =
    preparedEnv !== undefined
      ? new Map<object, string>([[preparedEnv.env, preparedEnv.canonical]])
      : undefined;
  return {
    ...identity,
    entry: { name: server.name, config: server.config as McpStdioServerConfig },
    key: connectionKey(identity, precomputed),
    ...(context.roots === undefined ? {} : { roots: context.roots }),
    ...(context.logPath === undefined ? {} : { logPath: context.logPath }),
  };
}
