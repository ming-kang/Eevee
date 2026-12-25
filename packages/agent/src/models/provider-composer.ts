import {
  type AnyModel,
  type Api,
  createProvider,
  type Model,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleInteractionsApi } from "@earendil-works/pi-ai/api/google-interactions.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { radiusProvider } from "@earendil-works/pi-ai/providers/radius";
import type { ModelsConfigDiagnostic } from "@eevee/protocol";
import {
  type ModelsConfig,
  ModelsConfigError,
  modelsConfigDiagnosticFor,
  type ProviderConfig,
} from "./model-config.ts";
import { isChatModel, transformModels } from "./model-transform.ts";
import {
  AUTH_HEADER_SUPPORTED_APIS,
  type ComposeEnvironment,
  hasRecognizedAuthHeader,
  validateAuthHeaderApis,
  wrapApiKeyAuth,
  wrapOAuthAuth,
} from "./provider-auth.ts";
import type { RemoteCatalogs } from "./remote-catalogs.ts";

export type ComposeOptions = {
  readonly env?: ComposeEnvironment;
  readonly remoteCatalogs?: RemoteCatalogs;
};

export type PreparedModelsConfig = {
  readonly providers: Provider[];
  readonly config: ModelsConfig;
  readonly diagnostics: readonly ModelsConfigDiagnostic[];
};

export const CHAT_API_STREAMS: Readonly<Record<string, () => ProviderStreams>> = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "azure-openai-responses": azureOpenAIResponsesApi,
  "openai-codex-responses": openAICodexResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
  "google-interactions": googleInteractionsApi,
  "google-vertex": googleVertexApi,
  "mistral-conversations": mistralConversationsApi,
  "bedrock-converse-stream": bedrockConverseStreamApi,
  "pi-messages": piMessagesApi,
};

type WrapProviderOptions = {
  readonly ensureApiKeyAuth?: boolean;
  readonly transform?: boolean;
};

function wrapProvider(
  base: Provider,
  config: ProviderConfig,
  env?: ComposeEnvironment,
  options: WrapProviderOptions = {},
): Provider {
  const baseUrl = config.baseUrl ?? base.baseUrl;
  const includeApiKey =
    (options.ensureApiKeyAuth ?? false) ||
    base.auth.apiKey !== undefined ||
    config.apiKey !== undefined ||
    hasRecognizedAuthHeader(config.headers);
  const { getAllModels } = base;

  let cached:
    | {
        readonly raw: readonly AnyModel[];
        readonly all: readonly AnyModel[];
        readonly chat: readonly Model<Api>[];
      }
    | undefined;
  const current = () => {
    const raw = getAllModels?.call(base) ?? base.getModels();
    if (cached === undefined || cached.raw !== raw) {
      const all = transformModels(raw, config, base.id, env);
      cached = { raw, all, chat: all.filter(isChatModel) };
    }
    return cached;
  };

  const shouldTransform = options.transform ?? true;
  return {
    ...base,
    name: config.name ?? base.name,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    auth: {
      ...(includeApiKey ? { apiKey: wrapApiKeyAuth(base.auth.apiKey, config, env) } : {}),
      ...(base.auth.oauth === undefined
        ? {}
        : { oauth: wrapOAuthAuth(base.auth.oauth, config, env) }),
    },
    ...(shouldTransform ? { getModels: () => current().chat } : {}),
    ...(getAllModels === undefined || !shouldTransform
      ? {}
      : { getAllModels: () => current().all }),
  };
}

function requireEndpoint(config: ProviderConfig, providerId: string): void {
  if (config.baseUrl === undefined) {
    const missing = (config.models ?? []).some((entry) => entry.baseUrl === undefined);
    if (missing || (config.models ?? []).length === 0) {
      throw new ModelsConfigError(
        `providers.${providerId}`,
        "custom providers need a baseUrl at provider or model level",
      );
    }
  }
  if (config.api === undefined) {
    const missing = (config.models ?? []).some((entry) => entry.api === undefined);
    if (missing || (config.models ?? []).length === 0) {
      throw new ModelsConfigError(
        `providers.${providerId}`,
        "custom providers need an api at provider or model level",
      );
    }
  }
}

function createCustomProvider(
  id: string,
  config: ProviderConfig,
  env?: ComposeEnvironment,
): Provider {
  requireEndpoint(config, id);
  const models = transformModels([], config, id, env);

  const apis = new Set<string>();
  for (const model of models) {
    if (isChatModel(model)) apis.add(model.api);
  }
  if (apis.size === 0 && config.api !== undefined) apis.add(config.api);

  const streams = new Map<string, ProviderStreams>();
  for (const api of apis) {
    const factory = CHAT_API_STREAMS[api];
    if (factory === undefined) {
      throw new ModelsConfigError(
        `providers.${id}`,
        `unknown api "${api}"; supported: ${Object.keys(CHAT_API_STREAMS).join(", ")}`,
      );
    }
    streams.set(api, factory());
  }
  validateAuthHeaderApis(id, config, models);

  const single = streams.size === 1 ? [...streams.values()][0] : undefined;
  const apiMap: Partial<Record<Api, ProviderStreams>> | undefined =
    single === undefined ? Object.fromEntries(streams) : undefined;

  const base = createProvider({
    id,
    ...(config.name === undefined ? {} : { name: config.name }),
    ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
    auth: {},
    models,
    ...(single === undefined ? {} : { api: single }),
    ...(apiMap === undefined ? {} : { api: apiMap }),
  });
  return wrapProvider(base, config, env, { ensureApiKeyAuth: true, transform: false });
}

function createRadiusProvider(id: string, config: ProviderConfig): Provider {
  if (config.baseUrl === undefined) {
    throw new ModelsConfigError(`providers.${id}`, 'oauth "radius" requires a baseUrl');
  }
  if (config.authHeader === true) {
    throw new ModelsConfigError(
      `providers.${id}.authHeader`,
      `authHeader is not supported for oauth "radius" (api "pi-messages"); supported APIs: ${[...AUTH_HEADER_SUPPORTED_APIS].join(", ")}`,
    );
  }
  return radiusProvider({
    id,
    ...(config.name === undefined ? {} : { name: config.name }),
    gateway: config.baseUrl,
  });
}

function composeSingleProvider(
  providerId: string,
  providerConfig: ProviderConfig,
  builtin: Provider | undefined,
  { env, remoteCatalogs }: ComposeOptions,
): Provider {
  const customRadius = builtin
    ? providerId === "radius" && providerConfig.baseUrl !== undefined
    : providerConfig.oauth === "radius";
  const base = customRadius ? createRadiusProvider(providerId, providerConfig) : builtin;
  if (!base) return createCustomProvider(providerId, providerConfig, env);

  const shipped = base.getAllModels?.() ?? base.getModels();
  validateAuthHeaderApis(
    providerId,
    providerConfig,
    transformModels(shipped, providerConfig, base.id, env),
  );
  return wrapProvider(remoteCatalogs?.extend(base) ?? base, providerConfig, env);
}

export function prepareModelsConfig(
  config: ModelsConfig,
  options: ComposeOptions & { readonly lenient?: boolean } = {},
): PreparedModelsConfig {
  const { lenient = false, remoteCatalogs } = options;
  const builtins = new Map(builtinProviders().map((provider) => [provider.id, provider]));
  const configured = new Map<string, Provider>();
  const validEntries: [string, ProviderConfig][] = [];
  const diagnostics: ModelsConfigDiagnostic[] = [];

  for (const [providerId, providerConfig] of Object.entries(config.providers)) {
    const builtin = builtins.get(providerId);
    try {
      const composed = composeSingleProvider(providerId, providerConfig, builtin, options);
      configured.set(providerId, composed);
      if (lenient) validEntries.push([providerId, providerConfig]);
      if (builtin !== undefined) builtins.delete(providerId);
    } catch (error) {
      if (!lenient) throw error;
      diagnostics.push(modelsConfigDiagnosticFor(error, `providers.${providerId}`));
    }
  }

  const unconfigured = [...builtins.values()].map(
    (provider) => remoteCatalogs?.extend(provider) ?? provider,
  );
  return {
    providers: [...unconfigured, ...configured.values()],
    config: lenient ? { providers: Object.fromEntries(validEntries) } : config,
    diagnostics,
  };
}
