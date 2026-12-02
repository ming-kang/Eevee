import type {
  AnyModel,
  ApiKeyAuth,
  AuthCheck,
  AuthResult,
  ModelAuth,
  Provider,
} from "@earendil-works/pi-ai";
import {
  isConfigValueConfigured,
  resolveConfigValue,
  resolveHeadersStrict,
} from "../shared/config-value.ts";
import { AUTH_HEADERS, REQUEST_AUTH_HEADER_NAMES } from "./auth-headers.ts";
import { ModelsConfigError, type ProviderConfig } from "./model-config.ts";
import { isChatModel, mergeHeaders } from "./model-transform.ts";

export type ComposeEnvironment = Readonly<Record<string, string | undefined>>;

export const AUTH_HEADER_SUPPORTED_APIS = new Set([
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
]);

export function resolveProviderAuthHeaders(
  config: Pick<ProviderConfig, "headers">,
  env?: ComposeEnvironment,
): Record<string, string> | undefined {
  return resolveHeadersStrict(config.headers, env);
}

export function withConfigHeaders(
  auth: ModelAuth,
  config: Pick<ProviderConfig, "headers" | "authHeader">,
  env?: ComposeEnvironment,
): ModelAuth {
  const configHeaders = resolveProviderAuthHeaders(config, env);
  let headers = mergeHeaders(auth.headers, configHeaders);
  let apiKey = auth.apiKey;
  if (config.authHeader === true && apiKey !== undefined) {
    headers = mergeHeaders(headers, { [AUTH_HEADERS.authorization]: `Bearer ${apiKey}` });
    apiKey = undefined;
  }
  if (!headers) return apiKey === auth.apiKey ? auth : { ...auth, apiKey };
  const result: ModelAuth = { ...auth, headers };
  if (apiKey === undefined) delete result.apiKey;
  return result;
}

function apiKeyAuthResult(
  config: ProviderConfig,
  key: string,
  source: string,
  credentialEnv?: Record<string, string>,
  env?: ComposeEnvironment,
): AuthResult {
  const auth = withConfigHeaders({ apiKey: key }, config, env);
  return {
    auth,
    ...(credentialEnv === undefined ? {} : { env: credentialEnv }),
    source,
  };
}

function configApiKeyConfigured(config: ProviderConfig, env?: ComposeEnvironment): boolean {
  return config.apiKey !== undefined && isConfigValueConfigured(config.apiKey, env);
}

export function hasRecognizedAuthHeader(
  headers: Readonly<Record<string, string>> | undefined,
): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((name) => REQUEST_AUTH_HEADER_NAMES.has(name.toLowerCase()));
}

function hasConfiguredAuthHeader(
  headers: Readonly<Record<string, string>> | undefined,
  env?: ComposeEnvironment,
): boolean {
  if (!headers) return false;
  return Object.entries(headers).some(
    ([name, value]) =>
      REQUEST_AUTH_HEADER_NAMES.has(name.toLowerCase()) &&
      value.trim().length > 0 &&
      isConfigValueConfigured(value, env),
  );
}

export function validateAuthHeaderApis(
  providerId: string,
  config: ProviderConfig,
  models: readonly AnyModel[],
): void {
  if (config.authHeader !== true) return;
  const apis = new Set<string>();
  if (config.api !== undefined) apis.add(config.api);
  for (const model of models) {
    if (isChatModel(model)) apis.add(model.api);
  }
  for (const api of apis) {
    if (!AUTH_HEADER_SUPPORTED_APIS.has(api)) {
      throw new ModelsConfigError(
        `providers.${providerId}.authHeader`,
        `authHeader is not supported for api "${api}"; supported APIs: ${[...AUTH_HEADER_SUPPORTED_APIS].join(", ")}`,
      );
    }
  }
}

export function wrapOAuthAuth(
  delegate: NonNullable<Provider["auth"]["oauth"]>,
  config: ProviderConfig,
  env?: ComposeEnvironment,
): NonNullable<Provider["auth"]["oauth"]> {
  return {
    ...delegate,
    toAuth: async (credential) => {
      const auth = await delegate.toAuth(credential);
      return withConfigHeaders(auth, config, env);
    },
  };
}

export function wrapApiKeyAuth(
  delegate: ApiKeyAuth | undefined,
  config: ProviderConfig,
  env?: ComposeEnvironment,
): ApiKeyAuth {
  const auth: ApiKeyAuth = {
    name: delegate?.name ?? config.name ?? "API key",
    resolve: async (input) => {
      input.signal.throwIfAborted();
      if (typeof input.credential?.key === "string" && input.credential.key.length > 0) {
        if (delegate) {
          const result = await delegate.resolve(input);
          if (result) {
            return { ...result, auth: withConfigHeaders(result.auth, config, env) };
          }
        }
        return apiKeyAuthResult(
          config,
          input.credential.key,
          "stored credential",
          input.credential.env,
          env,
        );
      }
      const configKey =
        config.apiKey === undefined ? undefined : resolveConfigValue(config.apiKey, env);
      if (configKey !== undefined) {
        return apiKeyAuthResult(config, configKey, "models.json", undefined, env);
      }
      if (delegate) {
        const result = await delegate.resolve(input);
        if (result) {
          return { ...result, auth: withConfigHeaders(result.auth, config, env) };
        }
      }
      if (hasRecognizedAuthHeader(config.headers)) {
        const resolvedHeaders = resolveProviderAuthHeaders(config, env);
        if (
          resolvedHeaders &&
          Object.entries(resolvedHeaders).some(
            ([name, value]) =>
              REQUEST_AUTH_HEADER_NAMES.has(name.toLowerCase()) && value.trim().length > 0,
          )
        ) {
          return {
            auth: { headers: resolvedHeaders },
            source: "models.json",
          };
        }
      }
      return undefined;
    },
    check: async (input): Promise<AuthCheck | undefined> => {
      input.signal.throwIfAborted();
      if (typeof input.credential?.key === "string" && input.credential.key.length > 0) {
        return { type: "api_key", source: "stored credential" };
      }
      if (configApiKeyConfigured(config, env)) {
        return { type: "api_key", source: "models.json" };
      }
      if (delegate?.check) {
        const checked = await delegate.check(input);
        if (checked) return checked;
      } else if (delegate) {
        const result = await delegate.resolve(input);
        if (result) return { type: "api_key", source: result.source };
      }
      if (hasConfiguredAuthHeader(config.headers, env)) {
        return { type: "api_key", source: "models.json" };
      }
      return undefined;
    },
  };
  if (delegate?.login) {
    auth.login = delegate.login;
  } else if (!delegate) {
    auth.login = async (interaction) => {
      interaction.signal.throwIfAborted();
      const key = await interaction.prompt({
        type: "secret",
        message: `Enter ${config.name ?? "provider"} API key`,
      });
      interaction.signal.throwIfAborted();
      return { type: "api_key", key };
    };
  }
  return auth;
}
