import {
  type AnyModel,
  type Api,
  createProvider,
  type Model,
  type Provider,
  type ProviderHeaders,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { azureOpenAIResponsesApi } from "@earendil-works/pi-ai/api/azure-openai-responses.lazy";
import { bedrockConverseStreamApi } from "@earendil-works/pi-ai/api/bedrock-converse-stream.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { googleVertexApi } from "@earendil-works/pi-ai/api/google-vertex.lazy";
import { mistralConversationsApi } from "@earendil-works/pi-ai/api/mistral-conversations.lazy";
import { openAICodexResponsesApi } from "@earendil-works/pi-ai/api/openai-codex-responses.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { piMessagesApi } from "@earendil-works/pi-ai/api/pi-messages.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { radiusProvider } from "@earendil-works/pi-ai/providers/radius";
import type { ModelsConfigDiagnostic } from "@eevee/protocol";
import { resolveHeadersStrict } from "../shared/config-value.ts";
import { isRecord } from "../shared/guards.ts";
import {
  type ModelsConfig,
  ModelsConfigError,
  modelsConfigDiagnosticFor,
  type ProviderConfig,
} from "./model-config.ts";
import { isChatModel, mergeHeaders, sameModelArray, transformModels } from "./model-transform.ts";
import {
  AUTH_HEADER_SUPPORTED_APIS,
  type ComposeEnvironment,
  hasRecognizedAuthHeader,
  validateAuthHeaderApis,
  wrapApiKeyAuth,
  wrapOAuthAuth,
} from "./provider-auth.ts";

export type { ComposeEnvironment };

export type ComposeOptions = {
  readonly env?: ComposeEnvironment;
};

export type LenientComposeResult = {
  readonly providers: Provider[];
  readonly validConfig: ModelsConfig;
  readonly diagnostics: readonly ModelsConfigDiagnostic[];
};

export const CHAT_API_STREAMS: Readonly<Record<string, () => ProviderStreams>> = {
  "openai-completions": openAICompletionsApi,
  "openai-responses": openAIResponsesApi,
  "azure-openai-responses": azureOpenAIResponsesApi,
  "openai-codex-responses": openAICodexResponsesApi,
  "anthropic-messages": anthropicMessagesApi,
  "google-generative-ai": googleGenerativeAIApi,
  "google-vertex": googleVertexApi,
  "mistral-conversations": mistralConversationsApi,
  "bedrock-converse-stream": bedrockConverseStreamApi,
  "pi-messages": piMessagesApi,
};

type WrapProviderOptions = {
  readonly ensureApiKeyAuth?: boolean;
  readonly transform?: boolean;
};

function resolveModelConfigHeaders(
  config: ProviderConfig,
  modelId: string,
  env?: ComposeEnvironment,
): Record<string, string> | undefined {
  const entry = config.models?.find((candidate) => candidate.id === modelId);
  const override = config.modelOverrides?.[modelId];
  const raw = mergeHeaders(entry?.headers, override?.headers);
  return resolveHeadersStrict(raw, env);
}

function wrapProvider(
  base: Provider,
  config: ProviderConfig,
  env?: ComposeEnvironment,
  options: WrapProviderOptions = {},
): Provider {
  const inject = <TOptions>(model: AnyModel, streamOptions: TOptions): TOptions => {
    const headers = resolveModelConfigHeaders(config, model.id, env);
    if (!headers) return streamOptions;
    const current = isRecord(streamOptions) ? streamOptions : undefined;
    const existing = isRecord(current?.headers) ? (current.headers as ProviderHeaders) : undefined;
    return { ...current, headers: mergeHeaders(headers, existing) } as TOptions;
  };
  const baseUrl = config.baseUrl ?? base.baseUrl;
  const includeApiKey =
    (options.ensureApiKeyAuth ?? false) ||
    base.auth.apiKey !== undefined ||
    config.apiKey !== undefined ||
    hasRecognizedAuthHeader(config.headers);
  const { getAllModels, fetchDeferred, cancelDeferred, generateImages, classify } = base;

  let cachedAll:
    | {
        readonly raw: readonly AnyModel[];
        readonly all: readonly AnyModel[];
        readonly rawChat: readonly Model<Api>[];
        readonly chat: readonly Model<Api>[];
      }
    | undefined;
  let cachedChat:
    | {
        readonly raw: readonly Model<Api>[];
        readonly chat: readonly Model<Api>[];
      }
    | undefined;

  const shouldTransform = options.transform ?? true;
  const wrappedGetAllModels =
    getAllModels === undefined || !shouldTransform
      ? undefined
      : (): readonly AnyModel[] => {
          const raw = getAllModels.call(base);
          if (cachedAll !== undefined && sameModelArray(raw, cachedAll.raw)) {
            return cachedAll.all;
          }
          const all = transformModels(raw, config, base.id);
          cachedAll = {
            raw,
            all,
            rawChat: raw.filter(isChatModel),
            chat: all.filter(isChatModel),
          };
          return all;
        };
  const wrappedGetModels = !shouldTransform
    ? undefined
    : (): readonly Model<Api>[] => {
        const raw = base.getModels();
        if (cachedChat !== undefined && sameModelArray(raw, cachedChat.raw)) {
          return cachedChat.chat;
        }
        if (cachedAll !== undefined && sameModelArray(raw, cachedAll.rawChat)) {
          cachedChat = { raw, chat: cachedAll.chat };
          return cachedAll.chat;
        }
        const chat = transformModels(raw, config, base.id).filter(isChatModel);
        cachedChat = { raw, chat };
        return chat;
      };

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
    ...(wrappedGetModels === undefined ? {} : { getModels: wrappedGetModels }),
    ...(wrappedGetAllModels === undefined ? {} : { getAllModels: wrappedGetAllModels }),
    stream: (model, context, streamOptions) =>
      base.stream(model, context, inject(model, streamOptions)),
    streamSimple: (model, context, streamOptions) =>
      base.streamSimple(model, context, inject(model, streamOptions)),
    ...(fetchDeferred === undefined
      ? {}
      : {
          fetchDeferred: (model, handle, streamOptions) =>
            fetchDeferred(model, handle, inject(model, streamOptions)),
        }),
    ...(cancelDeferred === undefined
      ? {}
      : {
          cancelDeferred: async (model, handle, streamOptions) => {
            await cancelDeferred(model, handle, inject(model, streamOptions));
          },
        }),
    ...(generateImages === undefined
      ? {}
      : {
          generateImages: (model, context, streamOptions) =>
            generateImages(model, context, inject(model, streamOptions)),
        }),
    ...(classify === undefined
      ? {}
      : {
          classify: (model, context, streamOptions) =>
            classify(model, context, inject(model, streamOptions)),
        }),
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
  const models = transformModels([], config, id);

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
  env: ComposeEnvironment | undefined,
): Provider {
  if (builtin !== undefined) {
    const wrapped = wrapProvider(builtin, providerConfig, env);
    const transformed = wrapped.getAllModels?.() ?? wrapped.getModels();
    validateAuthHeaderApis(providerId, providerConfig, transformed);
    return wrapped;
  }
  if (providerConfig.oauth === "radius") {
    const base = createRadiusProvider(providerId, providerConfig);
    const wrapped = wrapProvider(base, providerConfig, env);
    wrapped.getModels();
    return wrapped;
  }
  return createCustomProvider(providerId, providerConfig, env);
}

function planComposedProviders(
  config: ModelsConfig,
  options: ComposeOptions | undefined,
  lenient: boolean,
): LenientComposeResult {
  const builtins = new Map(builtinProviders().map((provider) => [provider.id, provider]));
  const configured = new Map<string, Provider>();
  const validEntries: [string, ProviderConfig][] = [];
  const diagnostics: ModelsConfigDiagnostic[] = [];

  for (const [providerId, providerConfig] of Object.entries(config.providers)) {
    const builtin = builtins.get(providerId);
    try {
      const composed = composeSingleProvider(providerId, providerConfig, builtin, options?.env);
      configured.set(providerId, composed);
      validEntries.push([providerId, providerConfig]);
      if (builtin !== undefined) builtins.delete(providerId);
    } catch (error) {
      if (!lenient) throw error;
      diagnostics.push(modelsConfigDiagnosticFor(error, `providers.${providerId}`));
    }
  }

  return {
    providers: [...builtins.values(), ...configured.values()],
    validConfig: { providers: Object.fromEntries(validEntries) },
    diagnostics,
  };
}

export function validateComposedModelsConfig(config: ModelsConfig): void {
  planComposedProviders(config, undefined, false);
}

export function composeProviders(config: ModelsConfig, options?: ComposeOptions): Provider[] {
  return planComposedProviders(config, options, false).providers;
}

export function composeProvidersLenient(
  config: ModelsConfig,
  options?: ComposeOptions,
): LenientComposeResult {
  return planComposedProviders(config, options, true);
}
