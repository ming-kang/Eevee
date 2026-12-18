import type { Api, CredentialStore, Model, Models, Provider } from "@earendil-works/pi-ai";
import { errorMessage, getConfigValueEnvVarNames } from "@eevee/agent";
import {
  type ComposeEnvironment,
  type ModelRuntime,
  type ProviderConfig,
  probeProviderModels,
  runModelSmokeTest,
  withConfigHeaders,
} from "@eevee/agent/models";
import {
  type BuiltinModelMatchRequest,
  type BuiltinModelMatchResponse,
  type CreateProviderRequest,
  type DeleteProviderResponse,
  describeProviderConnectionNote,
  type ImportProviderModelsRequest,
  type ImportProviderModelsResponse,
  isSecretReference,
  type ListModelsResponse,
  type ListProvidersResponse,
  type LoginInputRequest,
  mergeRedactedHeaders,
  type OkResponse,
  type ProbeProviderRequest,
  type ProbeProviderResponse,
  type ProviderCatalogResponse,
  type ProviderDetailResponse,
  REDACTED_SECRET,
  type RefreshModelsRequest,
  type RefreshModelsResponse,
  type ReloadModelsResponse,
  type SetApiKeyRequest,
  type SmokeTestModelRequest,
  type SmokeTestModelResponse,
  type StartLoginRequest,
  type StartLoginResponse,
  type UpsertProviderModelRequest,
  type UpsertProviderRequest,
  validateProviderBaseUrl,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import type { LoginSseFrame } from "./provider-login.ts";
import type { EngineStore } from "./store.ts";

export type ProvidersHandle = {
  catalog(): Promise<ProviderCatalogResponse>;
  detail(providerId: string): Promise<ProviderDetailResponse>;
  create(input: CreateProviderRequest): Promise<ProviderDetailResponse>;
  update(id: string, input: UpsertProviderRequest): Promise<ProviderDetailResponse>;
  delete(providerId: string): Promise<DeleteProviderResponse>;
  createModel(
    providerId: string,
    input: UpsertProviderModelRequest,
  ): Promise<ProviderDetailResponse>;
  updateModel(
    providerId: string,
    modelId: string,
    input: UpsertProviderModelRequest,
  ): Promise<ProviderDetailResponse>;
  deleteModel(providerId: string, modelId: string): Promise<ProviderDetailResponse>;
  probeDraft(input: ProbeProviderRequest, signal?: AbortSignal): Promise<ProbeProviderResponse>;
  probe(
    providerId: string,
    input?: ProbeProviderRequest,
    signal?: AbortSignal,
  ): Promise<ProbeProviderResponse>;
  importModels(
    providerId: string,
    input: ImportProviderModelsRequest,
  ): Promise<ImportProviderModelsResponse>;
  matchBuiltinModel(
    providerId: string,
    modelId: string,
    input?: BuiltinModelMatchRequest,
  ): Promise<BuiltinModelMatchResponse>;
  testModel(
    providerId: string,
    modelId: string,
    input?: SmokeTestModelRequest,
    signal?: AbortSignal,
  ): Promise<SmokeTestModelResponse>;
  list(): Promise<ListProvidersResponse>;
  setApiKey(providerId: string, input: SetApiKeyRequest): Promise<OkResponse>;
  logout(providerId: string): Promise<OkResponse>;
  startLogin(providerId: string, input: StartLoginRequest): Promise<StartLoginResponse>;
  subscribeLogin(
    providerId: string,
    sessionId: string,
    onFrame: (frame: LoginSseFrame) => void,
  ): () => void;
  submitLoginInput(providerId: string, sessionId: string, input: LoginInputRequest): OkResponse;
  cancelLogin(providerId: string, sessionId: string): OkResponse;
  listModels(opts?: {
    readonly provider?: string;
    readonly available?: boolean;
  }): Promise<ListModelsResponse>;
  refreshModels(input?: RefreshModelsRequest): Promise<RefreshModelsResponse>;
  reloadModels(): Promise<ReloadModelsResponse>;
};

export type ProviderDeps = {
  readonly models: () => Models;
  readonly credentials: () => CredentialStore | undefined;
  readonly runtime?: () => ModelRuntime;
  readonly onModelsRefreshed?: () => void;
  readonly store?: () => EngineStore;
  readonly env?: ComposeEnvironment;
  readonly fetch?: typeof globalThis.fetch;
};

export function requireModelRuntime(deps: ProviderDeps): ModelRuntime {
  const value = deps.runtime?.();
  if (value === undefined) {
    throw new EngineError(503, "models_runtime_unavailable", "Models runtime is unavailable");
  }
  return value;
}

export function providerOrThrow(models: Models, providerId: string): Provider {
  const provider = models.getProvider(providerId);
  if (provider === undefined) {
    throw new EngineError(404, "provider_not_found", `Unknown provider ${providerId}`);
  }
  return provider;
}

export function modelOrThrow(deps: ProviderDeps, providerId: string, modelId: string): Model<Api> {
  providerOrThrow(deps.models(), providerId);
  const model = deps.models().getModel(providerId, modelId);
  if (model === undefined) {
    throw new EngineError(
      404,
      "model_not_found",
      `Unknown model ${modelId} on provider ${providerId}`,
    );
  }
  return model;
}

export function providerModels(provider: Provider): readonly Model<Api>[] {
  try {
    return provider.getModels();
  } catch {
    return [];
  }
}

export function providerEndpoint(
  provider: Provider | undefined,
  config: ProviderConfig | undefined,
  models: readonly Model<Api>[],
) {
  function common(field: "api" | "baseUrl") {
    const first = models[0]?.[field];
    return models.every((model) => model[field] === first) ? first : undefined;
  }
  return {
    baseUrl: config?.baseUrl ?? provider?.baseUrl ?? common("baseUrl"),
    api: config?.api ?? common("api"),
  };
}

export function hasLiteralApiKey(config: ProviderConfig | undefined): boolean {
  const key = config?.apiKey;
  return (
    key !== undefined && !isSecretReference(key) && getConfigValueEnvVarNames(key).length === 0
  );
}

export async function setProviderApiKey(
  models: Models,
  credentials: CredentialStore | undefined,
  providerId: string,
  input: SetApiKeyRequest,
): Promise<void> {
  const provider = providerOrThrow(models, providerId);
  if (provider.auth.apiKey === undefined) {
    throw new EngineError(
      400,
      "auth_unsupported",
      `Provider ${providerId} does not support API key authentication`,
    );
  }
  if (!input.key && input.env === undefined) {
    throw new EngineError(400, "invalid_request", "API key request must provide key or env");
  }

  if (credentials !== undefined) {
    await credentials.modify(providerId, async () => ({
      type: "api_key",
      ...(input.key === undefined ? {} : { key: input.key }),
      ...(input.env === undefined ? {} : { env: input.env }),
    }));
    return;
  }

  if (provider.auth.apiKey.login !== undefined && input.key !== undefined) {
    await models.login(providerId, "api_key", {
      prompt: async () => input.key ?? "",
      notify: () => {},
    });
    return;
  }

  throw new EngineError(
    500,
    "credentials_unavailable",
    `Credential store is unavailable for provider ${providerId}`,
  );
}

export async function refreshModels(
  deps: ProviderDeps,
  input: RefreshModelsRequest = {},
  reloadRuntime: () => Promise<void> = async () => {
    await deps.runtime?.().reload();
  },
): Promise<RefreshModelsResponse> {
  await reloadRuntime();
  const models = deps.models();
  const result = await models.refresh({
    ...(input.providers === undefined ? {} : { providers: input.providers }),
    ...(input.force === undefined ? {} : { force: input.force }),
  });
  if (models === deps.models()) deps.onModelsRefreshed?.();
  const errors: Record<string, string> = {};
  for (const [providerId, error] of result.errors) {
    errors[providerId] = error.message;
  }
  return { refreshed: true, errors };
}

export async function probeProviderCatalog(
  deps: ProviderDeps,
  input: ProbeProviderRequest,
  signal: AbortSignal | undefined,
  providerId?: string,
): Promise<ProbeProviderResponse> {
  const provider =
    providerId === undefined ? undefined : providerOrThrow(deps.models(), providerId);
  const config =
    providerId === undefined ? undefined : deps.runtime?.().config().providers[providerId];
  const currentModels = provider === undefined ? [] : providerModels(provider);
  const endpoint = providerEndpoint(provider, config, currentModels);
  const baseUrl = input.baseUrl ?? endpoint.baseUrl;
  const api = input.api ?? endpoint.api;
  const connectionNote = describeProviderConnectionNote(baseUrl, api);
  if (baseUrl === undefined || !connectionNote) {
    return {
      ok: false,
      models: [],
      truncated: false,
      error:
        baseUrl === undefined ? "Provider base URL is required" : validateProviderBaseUrl(baseUrl),
    };
  }
  try {
    const apiKey = input.apiKey === REDACTED_SECRET ? undefined : input.apiKey;
    const overrides = {
      ...(input.headers === undefined
        ? {}
        : { headers: mergeRedactedHeaders(input.headers, config?.headers) }),
      ...(input.authHeader === undefined ? {} : { authHeader: input.authHeader }),
    };
    const auth =
      providerId === undefined
        ? withConfigHeaders({ apiKey }, overrides, deps.env)
        : await requireModelRuntime(deps).getProbeAuth(
            providerId,
            { apiKey, ...overrides },
            signal,
          );
    const result = await probeProviderModels({
      baseUrl,
      ...(api === undefined ? {} : { api }),
      auth,
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(signal === undefined ? {} : { signal }),
    });
    const existing = new Set(currentModels.map((model) => model.id));
    return {
      ok: true,
      catalogUrl: result.url,
      connectionNote,
      models: result.models.map((model) => ({
        id: model.id,
        ...(model.name === undefined ? {} : { name: model.name }),
        ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
        ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
        ...(model.input === undefined ? {} : { input: [...model.input] }),
        ...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
        exists: existing.has(model.id),
      })),
      truncated: result.truncated,
    };
  } catch (error) {
    return {
      ok: false,
      catalogUrl: connectionNote.text,
      connectionNote,
      models: [],
      truncated: false,
      error: errorMessage(error),
    };
  }
}

export async function testProviderModel(
  deps: ProviderDeps,
  providerId: string,
  modelId: string,
  input: SmokeTestModelRequest = {},
  signal?: AbortSignal,
): Promise<SmokeTestModelResponse> {
  modelOrThrow(deps, providerId, modelId);
  return runModelSmokeTest({
    models: deps.models(),
    providerId,
    modelId,
    ...(input.thinkingLevel === undefined ? {} : { thinkingLevel: input.thinkingLevel }),
    ...(input.testTools === undefined ? {} : { testTools: input.testTools }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(signal === undefined ? {} : { signal }),
  });
}
