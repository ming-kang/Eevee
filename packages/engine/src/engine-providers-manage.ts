import type { Api, Model, Models, Provider } from "@earendil-works/pi-ai";
import {
  deleteCustomModel,
  deleteModelOverride,
  deleteProviderConfig,
  encodeThinkingLevelConfig,
  getBuiltinProviderInfo,
  importCustomModels,
  isBuiltinProviderId,
  type ModelEntryConfig,
  type ModelEntryPatch,
  type ModelOverridePatch,
  type ModelsMutation,
  type ProviderConfig,
  type ProviderConfigPatch,
  patchCustomModel,
  upsertModelOverride,
  upsertProviderConfig,
} from "@eevee/agent/models";
import {
  ModelCostSchema,
  ModelEntryConfigSchema,
  ModelInputLimitsSchema,
  ModelPromptCacheSchema,
  mergeRedactedHeaders,
  type OkResponse,
  type ProviderDetailResponse,
  parseWithSchema,
  REDACTED_SECRET,
  SamplingParamsByThinkingLevelSchema,
  type SetApiKeyRequest,
  type UpsertProviderModelRequest,
  type UpsertProviderRequest,
  validateProviderBaseUrl,
} from "@eevee/protocol";
import { enqueueConfigMutation } from "./engine-config.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import {
  hasLiteralApiKey,
  modelOrThrow,
  type ProviderDeps,
  type ProvidersHandle,
  probeProviderCatalog,
  providerEndpoint,
  providerModels,
  providerOrThrow,
  refreshModels,
  requireModelRuntime,
  setProviderApiKey,
  testProviderModel,
} from "./engine-providers.ts";
import {
  type AffectedRoleAction,
  findAffectedModelRoles,
  getProviderCatalog,
  getProviderDetail,
  listModels,
  listProviders,
  matchBuiltinModel,
} from "./engine-providers-read.ts";
import type { LoginSessionManager } from "./provider-login.ts";
import type { KeyedSerialQueue } from "./serial-queue.ts";

export type { ProvidersHandle } from "./engine-providers.ts";

type MutablePatch<T> = { -readonly [K in keyof T]: T[K] };

function validateBaseUrlInput(baseUrl: string | null | undefined): void {
  if (typeof baseUrl === "string") {
    const error = validateProviderBaseUrl(baseUrl);
    if (error !== undefined) throw new EngineError(400, "invalid_request", error);
  }
}

function buildProviderPatch(
  input: UpsertProviderRequest,
  existing?: ProviderConfig,
): ProviderConfigPatch {
  validateBaseUrlInput(input.baseUrl);
  const patch: MutablePatch<ProviderConfigPatch> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.baseUrl !== undefined) patch.baseUrl = input.baseUrl;
  if (input.api !== undefined) patch.api = input.api;
  if (input.authHeader !== undefined) patch.authHeader = input.authHeader;
  if (input.oauth !== undefined) patch.oauth = input.oauth;
  if (input.compat !== undefined) patch.compat = input.compat;
  if (input.apiKey !== undefined && input.apiKey !== REDACTED_SECRET) {
    patch.apiKey = input.apiKey;
  }
  if (input.headers === null) {
    patch.headers = null;
  } else if (input.headers !== undefined) {
    const merged = mergeRedactedHeaders(input.headers, existing?.headers);
    if (merged !== undefined && Object.keys(merged).length > 0) {
      patch.headers = merged;
    } else if (existing?.headers !== undefined) {
      patch.headers = null;
    }
  }
  if (input.models !== undefined) {
    const existingById = new Map((existing?.models ?? []).map((entry) => [entry.id, entry]));
    patch.models = input.models.map((rawModel): ModelEntryConfig => {
      const parsed = parseWithSchema(ModelEntryConfigSchema, rawModel, "provider model");
      validateBaseUrlInput(parsed.baseUrl);
      if (parsed.headers === undefined) return parsed;
      const merged = mergeRedactedHeaders(parsed.headers, existingById.get(parsed.id)?.headers);
      const { headers: _omit, ...rest } = parsed;
      return merged === undefined || Object.keys(merged).length === 0
        ? rest
        : { ...rest, headers: merged };
    });
  }
  return patch;
}

function buildCommonModelPatch(
  input: UpsertProviderModelRequest,
  options: {
    readonly existingHeaders?: Readonly<Record<string, string>>;
    readonly builtinMap?: Model<Api>["thinkingLevelMap"];
    readonly effectiveApi?: string;
  },
): Omit<ModelOverridePatch, "cost"> {
  const patch: MutablePatch<Omit<ModelOverridePatch, "cost">> = {};
  if (input.name !== undefined) patch.name = input.name;
  if (input.reasoning !== undefined) patch.reasoning = input.reasoning;
  if (input.input !== undefined) patch.input = input.input;
  if (input.contextWindow !== undefined) patch.contextWindow = input.contextWindow;
  if (input.maxTokens !== undefined) patch.maxTokens = input.maxTokens;
  if (input.samplingParams !== undefined) patch.samplingParams = input.samplingParams;
  if (input.compat !== undefined) patch.compat = input.compat;

  if (input.promptCache === null) {
    patch.promptCache = null;
  } else if (input.promptCache !== undefined) {
    patch.promptCache = parseWithSchema(ModelPromptCacheSchema, input.promptCache, "promptCache");
  }

  if (input.inputLimits === null) {
    patch.inputLimits = null;
  } else if (input.inputLimits !== undefined) {
    patch.inputLimits = parseWithSchema(ModelInputLimitsSchema, input.inputLimits, "inputLimits");
  }

  if (input.samplingParamsByThinkingLevel === null) {
    patch.samplingParamsByThinkingLevel = null;
  } else if (input.samplingParamsByThinkingLevel !== undefined) {
    patch.samplingParamsByThinkingLevel = parseWithSchema(
      SamplingParamsByThinkingLevelSchema,
      input.samplingParamsByThinkingLevel,
      "samplingParamsByThinkingLevel",
    );
  }

  if (input.headers === null) {
    patch.headers = null;
  } else if (input.headers !== undefined) {
    const merged = mergeRedactedHeaders(input.headers, options.existingHeaders);
    patch.headers = merged === undefined || Object.keys(merged).length === 0 ? null : merged;
  }

  if (input.thinkingLevels !== undefined) {
    patch.thinkingLevelMap =
      input.thinkingLevels === null
        ? null
        : (encodeThinkingLevelConfig(input.thinkingLevels, {
            ...(options.builtinMap === undefined ? {} : { builtinMap: options.builtinMap }),
            ...(options.effectiveApi === undefined ? {} : { api: options.effectiveApi }),
          }) ?? null);
  }

  return patch;
}

function buildCustomModelPatch(
  input: UpsertProviderModelRequest,
  existingHeaders?: Readonly<Record<string, string>>,
  effectiveApi?: string,
): ModelEntryPatch {
  validateBaseUrlInput(input.baseUrl);
  const patch: MutablePatch<ModelEntryPatch> = {
    ...buildCommonModelPatch(input, { existingHeaders, effectiveApi }),
  };
  if (input.api !== undefined) patch.api = input.api;
  if (input.baseUrl !== undefined) patch.baseUrl = input.baseUrl;
  if (input.cost === null) {
    patch.cost = null;
  } else if (input.cost !== undefined) {
    patch.cost = parseWithSchema(ModelCostSchema, input.cost, "model cost");
  }
  return patch;
}

function newModelDefaults(provider: Provider, config: ProviderConfig | undefined) {
  const { api, baseUrl } = providerEndpoint(provider, config, providerModels(provider));
  return {
    ...(config?.api === undefined && api !== undefined ? { api } : {}),
    ...(config?.baseUrl === undefined && baseUrl !== undefined ? { baseUrl } : {}),
  };
}

function buildModelOverridePatch(
  input: UpsertProviderModelRequest,
  builtinMap: Model<Api>["thinkingLevelMap"],
  effectiveApi: string,
  existingHeaders?: Readonly<Record<string, string>>,
): ModelOverridePatch {
  if (input.api != null || input.baseUrl != null) {
    throw new EngineError(
      400,
      "invalid_request",
      "api and baseUrl can only be changed on custom model entries",
    );
  }
  const patch: MutablePatch<ModelOverridePatch> = {
    ...buildCommonModelPatch(input, { existingHeaders, builtinMap, effectiveApi }),
  };
  if (input.cost !== undefined) patch.cost = input.cost;
  return patch;
}

async function finishProviderMutation(
  deps: ProviderDeps,
  providerId: string,
  affectedAction?: { readonly action: AffectedRoleAction; readonly modelId?: string },
): Promise<ProviderDetailResponse> {
  const detail = await getProviderDetail(deps, providerId);
  if (affectedAction === undefined) return detail;
  const affectedRoles = findAffectedModelRoles(
    deps,
    providerId,
    affectedAction.action,
    affectedAction.modelId,
  );
  return affectedRoles.length === 0 ? detail : { ...detail, affectedRoles };
}

export type ProvidersHandleDeps = {
  readonly providerDeps: ProviderDeps;
  readonly loginSessions: LoginSessionManager;
  readonly mutationQueue: KeyedSerialQueue;
  readonly assertOpen: () => void;
};

export function createProvidersHandle(deps: ProvidersHandleDeps): ProvidersHandle {
  const { providerDeps, loginSessions, mutationQueue, assertOpen } = deps;
  const edit = <T>(
    mutation: ModelsMutation<T>,
    changeCredential?: (models: Models) => Promise<void>,
  ) => requireModelRuntime(providerDeps).editConfig(mutation, changeCredential);
  const inGlobalMutation = <T>(fn: () => Promise<T>): Promise<T> => enqueueConfigMutation(deps, fn);
  const inProviderAuthMutation = <T>(providerId: string, fn: () => Promise<T>): Promise<T> =>
    inGlobalMutation(() =>
      mutationQueue.enqueue(`provider-auth:${providerId}`, async () => {
        assertOpen();
        if (loginSessions.hasActiveForProvider(providerId)) {
          throw new EngineError(
            409,
            "auth_in_progress",
            `Authentication is already in progress for provider ${providerId}`,
          );
        }
        return fn();
      }),
    );
  const saveKey = (id: string, input: SetApiKeyRequest) => (models: Models) =>
    setProviderApiKey(models, providerDeps.credentials(), id, input);
  const changeAuth = (id: string, change: (models: Models) => Promise<void>): Promise<OkResponse> =>
    inProviderAuthMutation(id, async () => {
      providerOrThrow(providerDeps.models(), id);
      if (hasLiteralApiKey(providerDeps.runtime?.().config().providers[id])) {
        await edit(upsertProviderConfig(id, { apiKey: null }), change);
      } else {
        await change(providerDeps.models());
      }
      return { ok: true };
    });

  return {
    catalog: guardAsync(assertOpen, () => getProviderCatalog(providerDeps)),
    detail: guardAsync(assertOpen, (providerId) => getProviderDetail(providerDeps, providerId)),

    create: guardAsync(assertOpen, (input) => {
      const id = input.id?.trim();
      if (!id) throw new EngineError(400, "invalid_request", "Provider id is required");
      if (input.credential && input.apiKey != null) {
        throw new EngineError(
          400,
          "invalid_request",
          "Specify either credential or apiKey, not both",
        );
      }
      return inProviderAuthMutation(id, async () => {
        if (providerDeps.models().getProvider(id) !== undefined) {
          throw new EngineError(409, "provider_exists", `Provider ${id} already exists`);
        }
        await edit(
          upsertProviderConfig(id, buildProviderPatch(input)),
          input.credential && saveKey(id, input.credential),
        );
        return finishProviderMutation(providerDeps, id);
      });
    }),

    update: guardAsync(assertOpen, (providerId, input) =>
      inGlobalMutation(async () => {
        providerOrThrow(providerDeps.models(), providerId);
        if (input.id !== undefined && input.id !== providerId) {
          throw new EngineError(400, "invalid_request", "Provider id cannot be changed");
        }
        const existing = requireModelRuntime(providerDeps).config().providers[providerId];
        await edit(upsertProviderConfig(providerId, buildProviderPatch(input, existing)));
        return finishProviderMutation(providerDeps, providerId, { action: "provider_updated" });
      }),
    ),

    delete: guardAsync(assertOpen, (providerId) =>
      inProviderAuthMutation(providerId, async () => {
        const models = providerDeps.models();
        providerOrThrow(models, providerId);
        await edit(
          deleteProviderConfig(providerId),
          isBuiltinProviderId(providerId) ? undefined : () => models.logout(providerId),
        );
        const affectedRoles = findAffectedModelRoles(providerDeps, providerId, "provider_deleted");
        return { ok: true, ...(affectedRoles.length === 0 ? {} : { affectedRoles }) };
      }),
    ),

    createModel: guardAsync(assertOpen, (providerId, input) =>
      inGlobalMutation(async () => {
        const provider = providerOrThrow(providerDeps.models(), providerId);
        const modelId = input.id?.trim();
        if (!modelId) throw new EngineError(400, "invalid_request", "Model id is required");
        if (providerDeps.models().getModel(providerId, modelId) !== undefined) {
          throw new EngineError(
            409,
            "model_exists",
            `Model ${modelId} already exists on provider ${providerId}`,
          );
        }
        const config = requireModelRuntime(providerDeps).config().providers[providerId];
        const defaults = newModelDefaults(provider, config);
        const patch = buildCustomModelPatch(
          input,
          undefined,
          input.api ?? config?.api ?? defaults.api,
        );
        await edit(patchCustomModel(providerId, modelId, { ...defaults, ...patch }));
        return finishProviderMutation(providerDeps, providerId);
      }),
    ),

    updateModel: guardAsync(assertOpen, (providerId, modelId, input) =>
      inGlobalMutation(async () => {
        const currentModel = modelOrThrow(providerDeps, providerId, modelId);
        if (input.id !== undefined && input.id !== modelId) {
          throw new EngineError(400, "invalid_request", "Model id cannot be changed");
        }
        const config = requireModelRuntime(providerDeps).config().providers[providerId];
        const custom = config?.models?.find((entry) => entry.id === modelId);
        if (custom !== undefined) {
          const patch = buildCustomModelPatch(
            input,
            custom.headers,
            input.api ?? config?.api ?? currentModel.api,
          );
          await edit(patchCustomModel(providerId, modelId, patch));
        } else {
          const reference = getBuiltinProviderInfo(providerId)?.models.find(
            (candidate) => candidate.id === modelId,
          );
          const existingHeaders =
            config?.modelOverrides?.[modelId]?.headers ?? currentModel.headers;
          await edit(
            upsertModelOverride(
              providerId,
              modelId,
              buildModelOverridePatch(
                input,
                reference?.thinkingLevelMap,
                currentModel.api,
                existingHeaders,
              ),
            ),
          );
        }
        return finishProviderMutation(providerDeps, providerId, {
          action: "model_updated",
          modelId,
        });
      }),
    ),

    deleteModel: guardAsync(assertOpen, (providerId, modelId) =>
      inGlobalMutation(async () => {
        modelOrThrow(providerDeps, providerId, modelId);
        const config = requireModelRuntime(providerDeps).config().providers[providerId];
        if (config?.models?.some((entry) => entry.id === modelId)) {
          await edit(deleteCustomModel(providerId, modelId));
        } else {
          await edit(deleteModelOverride(providerId, modelId));
        }
        return finishProviderMutation(providerDeps, providerId, {
          action: "model_deleted",
          modelId,
        });
      }),
    ),

    probeDraft: guardAsync(assertOpen, (input, signal) =>
      probeProviderCatalog(providerDeps, input, signal),
    ),
    probe: guardAsync(assertOpen, (providerId, input = {}, signal) =>
      probeProviderCatalog(providerDeps, input, signal, providerId),
    ),

    importModels: guardAsync(assertOpen, (providerId, input) =>
      inGlobalMutation(async () => {
        const provider = providerOrThrow(providerDeps.models(), providerId);
        const config = requireModelRuntime(providerDeps).config().providers[providerId];
        const defaults = newModelDefaults(provider, config);
        const entries = input.models.map((model) => {
          validateBaseUrlInput(model.baseUrl);
          return { ...defaults, ...model };
        });
        const imported = await edit(importCustomModels(providerId, entries));
        return {
          imported,
          provider: (await getProviderDetail(providerDeps, providerId)).provider,
        };
      }),
    ),

    matchBuiltinModel: guardAsync(assertOpen, (providerId, modelId, input = {}) =>
      matchBuiltinModel(providerDeps, providerId, modelId, input),
    ),
    testModel: guardAsync(assertOpen, (providerId, modelId, input = {}, signal) =>
      testProviderModel(providerDeps, providerId, modelId, input, signal),
    ),
    list: guardAsync(assertOpen, () => listProviders(providerDeps)),
    setApiKey: guardAsync(assertOpen, (providerId, input) =>
      changeAuth(providerId, saveKey(providerId, input)),
    ),
    logout: guardAsync(assertOpen, (providerId) =>
      changeAuth(providerId, (models) => models.logout(providerId)),
    ),
    startLogin: guardAsync(assertOpen, (providerId, input) =>
      inGlobalMutation(() =>
        mutationQueue.enqueue(`provider-auth:${providerId}`, async () => {
          assertOpen();
          return loginSessions.start(providerDeps.models(), providerId, input.type);
        }),
      ),
    ),
    subscribeLogin: guardSync(assertOpen, (providerId, sessionId, onFrame) =>
      loginSessions.subscribe(providerId, sessionId, onFrame),
    ),
    submitLoginInput: guardSync(assertOpen, (providerId, sessionId, input) =>
      loginSessions.submitInput(providerId, sessionId, input),
    ),
    cancelLogin: guardSync(assertOpen, (providerId, sessionId) =>
      loginSessions.cancel(providerId, sessionId),
    ),
    listModels: guardAsync(assertOpen, (opts) => listModels(providerDeps, opts)),
    refreshModels: guardAsync(assertOpen, (input = {}) =>
      refreshModels(providerDeps, input, () =>
        inGlobalMutation(async () => {
          await providerDeps.runtime?.().reload();
        }),
      ),
    ),
    reloadModels: guardAsync(assertOpen, () =>
      inGlobalMutation(async () => {
        const currentRuntime = requireModelRuntime(providerDeps);
        await currentRuntime.reload();
        return {
          reloaded: true,
          providerCount: providerDeps.models().getProviders().length,
          modelCount: providerDeps.models().getModels().length,
          diagnostics: [...currentRuntime.configDiagnostics()],
        };
      }),
    ),
  };
}
