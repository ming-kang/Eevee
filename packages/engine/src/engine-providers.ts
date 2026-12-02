import type {
  Api,
  CredentialStore,
  Model,
  ModelAuth,
  Models,
  Provider,
} from "@earendil-works/pi-ai";
import {
  type ComposeEnvironment,
  describeConnectionUrl,
  type ModelRuntime,
  modelCatalogUrl,
  probeProviderModels,
  runModelSmokeTest,
  withConfigHeaders,
} from "@eevee/agent/models";
import {
  type BuiltinModelMatchRequest,
  type BuiltinModelMatchResponse,
  type DeleteProviderResponse,
  type ImportProviderModelsRequest,
  type ImportProviderModelsResponse,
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
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import type { LoginSseFrame } from "./login-sessions.ts";
import type { EngineStore } from "./store.ts";

export type ProvidersHandle = {
  catalog(): Promise<ProviderCatalogResponse>;
  detail(providerId: string): Promise<ProviderDetailResponse>;
  create(input: UpsertProviderRequest): Promise<ProviderDetailResponse>;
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
  readonly modelsFile?: () => string;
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

export function providerOrThrow(deps: ProviderDeps, providerId: string): Provider {
  const provider = deps.models().getProvider(providerId);
  if (provider === undefined) {
    throw new EngineError(404, "provider_not_found", `Unknown provider ${providerId}`);
  }
  return provider;
}

export function modelOrThrow(deps: ProviderDeps, providerId: string, modelId: string): Model<Api> {
  providerOrThrow(deps, providerId);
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

export async function setProviderApiKey(
  deps: ProviderDeps,
  providerId: string,
  input: SetApiKeyRequest,
): Promise<OkResponse> {
  const models = deps.models();
  const provider = providerOrThrow(deps, providerId);
  if (provider.auth.apiKey === undefined) {
    throw new EngineError(
      400,
      "auth_unsupported",
      `Provider ${providerId} does not support API key authentication`,
    );
  }
  if (
    (input.key === undefined && input.env === undefined) ||
    (input.key !== undefined && input.key.length === 0 && input.env === undefined)
  ) {
    throw new EngineError(400, "invalid_request", "API key request must provide key or env");
  }

  const credentials = deps.credentials();
  if (credentials !== undefined) {
    await credentials.modify(providerId, async () => ({
      type: "api_key",
      ...(input.key === undefined ? {} : { key: input.key }),
      ...(input.env === undefined ? {} : { env: input.env }),
    }));
    return { ok: true };
  }

  if (provider.auth.apiKey.login !== undefined && input.key !== undefined) {
    await models.login(providerId, "api_key", {
      prompt: async () => input.key ?? "",
      notify: () => {},
    });
    return { ok: true };
  }

  throw new EngineError(
    500,
    "credentials_unavailable",
    `Credential store is unavailable for provider ${providerId}`,
  );
}

export async function logoutProvider(deps: ProviderDeps, providerId: string): Promise<OkResponse> {
  providerOrThrow(deps, providerId);
  await deps.models().logout(providerId);
  return { ok: true };
}

export async function refreshModels(
  deps: ProviderDeps,
  input: RefreshModelsRequest = {},
  reloadRuntime: () => Promise<void> = async () => {
    await deps.runtime?.().reload();
  },
): Promise<RefreshModelsResponse> {
  await reloadRuntime();
  const result = await deps.models().refresh({
    ...(input.providers === undefined ? {} : { providers: input.providers }),
    ...(input.force === undefined ? {} : { force: input.force }),
  });
  const errors: Record<string, string> = {};
  for (const [providerId, error] of result.errors) {
    errors[providerId] = error.message;
  }
  return { refreshed: true, errors };
}

function draftAuth(
  input: ProbeProviderRequest,
  saved?: ModelAuth,
  env?: ComposeEnvironment,
): ModelAuth | undefined {
  const savedStringHeaders =
    saved?.headers === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(saved.headers).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
  const mergedInputHeaders = mergeRedactedHeaders(input.headers, savedStringHeaders);
  const baseAuth: ModelAuth = {
    ...(saved?.apiKey === undefined ? {} : { apiKey: saved.apiKey }),
    ...(input.apiKey === undefined || input.apiKey === REDACTED_SECRET
      ? {}
      : { apiKey: input.apiKey }),
    ...(saved?.headers === undefined ? {} : { headers: saved.headers }),
  };
  const auth = withConfigHeaders(
    baseAuth,
    {
      ...(mergedInputHeaders === undefined ? {} : { headers: mergedInputHeaders }),
      ...(input.authHeader === undefined ? {} : { authHeader: input.authHeader }),
    },
    env,
  );
  if (auth.apiKey === undefined && Object.keys(auth.headers ?? {}).length === 0) return undefined;
  return auth;
}

export async function probeProviderCatalog(
  deps: ProviderDeps,
  input: ProbeProviderRequest,
  signal: AbortSignal | undefined,
  providerId?: string,
): Promise<ProbeProviderResponse> {
  const provider = providerId === undefined ? undefined : providerOrThrow(deps, providerId);
  const config =
    providerId === undefined ? undefined : requireModelRuntime(deps).config().providers[providerId];
  const currentModels = provider === undefined ? [] : providerModels(provider);
  const saved =
    providerId === undefined
      ? undefined
      : (
          await deps.models().getAuth(providerId, {
            ...(signal === undefined ? {} : { signal }),
            ...(input.apiKey === undefined || input.apiKey === REDACTED_SECRET
              ? {}
              : { apiKey: input.apiKey }),
          })
        )?.auth;
  const baseUrl = input.baseUrl ?? provider?.baseUrl ?? currentModels[0]?.baseUrl;
  const api =
    input.api ?? config?.api ?? (currentModels.length === 1 ? currentModels[0]?.api : undefined);
  const connectionNote = describeConnectionUrl(api, baseUrl);
  if (baseUrl === undefined) {
    return {
      ok: false,
      ...(connectionNote === undefined ? {} : { connectionNote }),
      models: [],
      truncated: false,
      error: "Provider base URL is required",
    };
  }
  try {
    const result = await probeProviderModels({
      baseUrl,
      ...(api === undefined ? {} : { api }),
      auth: draftAuth(input, saved, deps.env),
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(signal === undefined ? {} : { signal }),
    });
    const existing = new Set(currentModels.map((model) => model.id));
    return {
      ok: true,
      catalogUrl: result.url,
      ...(connectionNote === undefined ? {} : { connectionNote }),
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
    let catalogUrl: string | undefined;
    try {
      catalogUrl = modelCatalogUrl(new URL(baseUrl), api).toString();
    } catch {}
    return {
      ok: false,
      ...(catalogUrl === undefined ? {} : { catalogUrl }),
      ...(connectionNote === undefined ? {} : { connectionNote }),
      models: [],
      truncated: false,
      error: error instanceof Error ? error.message : String(error),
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
