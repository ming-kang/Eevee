import type { Api, Model } from "@earendil-works/pi-ai";
import {
  deleteCustomModel,
  deleteModelOverride,
  deleteProviderConfig,
  encodeThinkingLevelConfig,
  getBuiltinProviderInfo,
  importCustomModels,
  type ModelEntryConfig,
  type ModelEntryPatch,
  type ModelOverridePatch,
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
  type ProviderDetailResponse,
  parseWithSchema,
  REDACTED_SECRET,
  SamplingParamsByThinkingLevelSchema,
  type UpsertProviderModelRequest,
  type UpsertProviderRequest,
  validateProviderBaseUrl,
} from "@eevee/protocol";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import {
  logoutProvider,
  modelOrThrow,
  type ProviderDeps,
  type ProvidersHandle,
  probeProviderCatalog,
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
import type { LoginSessionManager } from "./login-sessions.ts";
import type { KeyedSerialQueue } from "./serial-queue.ts";

export type { ProvidersHandle } from "./engine-providers.ts";

type MutablePatch<T> = { -readonly [K in keyof T]: T[K] };

function modelsFile(deps: ProviderDeps): string {
  const value = deps.modelsFile?.();
  if (value === undefined) {
    throw new EngineError(503, "models_runtime_unavailable", "Models file is unavailable");
  }
  return value;
}

function validateProviderInput(input: UpsertProviderRequest): void {
  if (typeof input.baseUrl === "string") {
    const error = validateProviderBaseUrl(input.baseUrl);
    if (error !== undefined) throw new EngineError(400, "invalid_request", error);
  }
}

function buildProviderPatch(
  input: UpsertProviderRequest,
  existing?: ProviderConfig,
): ProviderConfigPatch {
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
  await requireModelRuntime(deps).reload();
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
  const inGlobalMutation = <T>(fn: () => Promise<T>): Promise<T> =>
    mutationQueue.enqueue("global", async () => {
      assertOpen();
      return fn();
    });
  const inProviderAuthMutation = <T>(providerId: string, fn: () => Promise<T>): Promise<T> =>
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
    });

  return {
    catalog: guardAsync(assertOpen, () => getProviderCatalog(providerDeps)),
    detail: guardAsync(assertOpen, (providerId) => getProviderDetail(providerDeps, providerId)),

    create: guardAsync(assertOpen, (input) =>
      inGlobalMutation(async () => {
        const id = input.id?.trim();
        if (!id) throw new EngineError(400, "invalid_request", "Provider id is required");
        if (providerDeps.models().getProvider(id) !== undefined) {
          throw new EngineError(409, "provider_exists", `Provider ${id} already exists`);
        }
        validateProviderInput(input);
        await upsertProviderConfig(modelsFile(providerDeps), id, buildProviderPatch(input));
        return finishProviderMutation(providerDeps, id);
      }),
    ),

    update: guardAsync(assertOpen, (providerId, input) =>
      inGlobalMutation(async () => {
        providerOrThrow(providerDeps, providerId);
        if (input.id !== undefined && input.id !== providerId) {
          throw new EngineError(400, "invalid_request", "Provider id cannot be changed");
        }
        validateProviderInput(input);
        const existing = requireModelRuntime(providerDeps).config().providers[providerId];
        await upsertProviderConfig(
          modelsFile(providerDeps),
          providerId,
          buildProviderPatch(input, existing),
        );
        return finishProviderMutation(providerDeps, providerId, { action: "provider_updated" });
      }),
    ),

    delete: guardAsync(assertOpen, (providerId) =>
      inGlobalMutation(async () => {
        providerOrThrow(providerDeps, providerId);
        await deleteProviderConfig(modelsFile(providerDeps), providerId);
        await requireModelRuntime(providerDeps).reload();
        const affectedRoles = findAffectedModelRoles(providerDeps, providerId, "provider_deleted");
        return { ok: true, ...(affectedRoles.length === 0 ? {} : { affectedRoles }) };
      }),
    ),

    createModel: guardAsync(assertOpen, (providerId, input) =>
      inGlobalMutation(async () => {
        providerOrThrow(providerDeps, providerId);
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
        const patch = buildCustomModelPatch(input, undefined, input.api ?? config?.api);
        await patchCustomModel(modelsFile(providerDeps), providerId, modelId, patch);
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
          await patchCustomModel(modelsFile(providerDeps), providerId, modelId, patch);
        } else {
          const reference = getBuiltinProviderInfo(providerId)?.models.find(
            (candidate) => candidate.id === modelId,
          );
          const existingHeaders =
            config?.modelOverrides?.[modelId]?.headers ?? currentModel.headers;
          await upsertModelOverride(
            modelsFile(providerDeps),
            providerId,
            modelId,
            buildModelOverridePatch(
              input,
              reference?.thinkingLevelMap,
              currentModel.api,
              existingHeaders,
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
          await deleteCustomModel(modelsFile(providerDeps), providerId, modelId);
        } else {
          await deleteModelOverride(modelsFile(providerDeps), providerId, modelId);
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
        providerOrThrow(providerDeps, providerId);
        const { imported } = await importCustomModels(
          modelsFile(providerDeps),
          providerId,
          input.models,
        );
        await requireModelRuntime(providerDeps).reload();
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
      inProviderAuthMutation(providerId, () => setProviderApiKey(providerDeps, providerId, input)),
    ),
    logout: guardAsync(assertOpen, (providerId) =>
      inProviderAuthMutation(providerId, () => logoutProvider(providerDeps, providerId)),
    ),
    startLogin: guardAsync(assertOpen, (providerId, input) =>
      mutationQueue.enqueue(`provider-auth:${providerId}`, async () => {
        assertOpen();
        return loginSessions.start(providerDeps.models(), providerId, input.type);
      }),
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
