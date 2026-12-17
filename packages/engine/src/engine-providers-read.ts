import {
  type Api,
  getSupportedThinkingLevels,
  type Model,
  type Models,
  type Provider,
} from "@earendil-works/pi-ai";
import {
  compatFieldsForApi,
  computeBuiltinFieldDiffs,
  decodeThinkingLevelConfig,
  getBuiltinProviderIds,
  getBuiltinProviderInfo,
  isBuiltinProviderId,
  type ModelRuntime,
  type ModelsConfig,
  matchBuiltinModels,
  type ProviderConfig,
  SUPPORTED_CHAT_APIS,
} from "@eevee/agent/models";
import {
  type AffectedModelReference,
  type AffectedModelRole,
  type BuiltinModelMatchRequest,
  type BuiltinModelMatchResponse,
  describeProviderConnectionNote,
  type ListModelsResponse,
  type ListProvidersResponse,
  type ModelChoice,
  type ModelDetail,
  type ModelInfo,
  type ProviderCatalogResponse,
  type ProviderDetail,
  type ProviderDetailResponse,
  type ProviderSummary,
  redactHeaders,
} from "@eevee/protocol";
import { readEngineSettings, readModelProfiles } from "./engine-config.ts";
import {
  hasLiteralApiKey,
  modelOrThrow,
  type ProviderDeps,
  providerEndpoint,
  providerModels,
  providerOrThrow,
} from "./engine-providers.ts";

export type ProviderSummaryContext = {
  readonly models?: Models;
  readonly runtime?: ModelRuntime;
  readonly config?: ModelsConfig;
};

export type AffectedRoleAction =
  | "provider_deleted"
  | "provider_updated"
  | "model_deleted"
  | "model_updated";

export async function summarizeProvider(
  deps: ProviderDeps,
  provider: Provider,
  context?: ProviderSummaryContext,
): Promise<ProviderSummary> {
  const models = context?.models ?? deps.models();
  const runtime = context?.runtime ?? deps.runtime?.();
  const config = context?.config ?? runtime?.config();
  const check = await models.checkAuth(provider.id);
  const auth = runtime ? await runtime.getAuthSummary(provider.id) : undefined;
  const providerConfig = config?.providers[provider.id];
  const modelCount = providerModels(provider).length;
  return {
    id: provider.id,
    name: provider.name,
    ...(provider.baseUrl === undefined ? {} : { baseUrl: provider.baseUrl }),
    authMethods: {
      apiKey: provider.auth.apiKey !== undefined,
      apiKeyLogin: provider.auth.apiKey?.login !== undefined,
      oauth: provider.auth.oauth !== undefined,
      ...(provider.auth.oauth?.name === undefined ? {} : { oauthName: provider.auth.oauth.name }),
      ...(provider.auth.oauth?.loginLabel === undefined
        ? {}
        : { oauthLabel: provider.auth.oauth.loginLabel }),
    },
    configured: auth?.configured ?? check !== undefined,
    ...((auth?.type ?? check?.type) === undefined ? {} : { authType: auth?.type ?? check?.type }),
    ...((auth?.source ?? check?.source) === undefined
      ? {}
      : { authSource: auth?.source ?? check?.source }),
    modelCount,
    kind: isBuiltinProviderId(provider.id) ? ("builtin" as const) : ("custom" as const),
    ...(providerConfig?.api === undefined ? {} : { api: providerConfig.api }),
    hasConfigOverride: providerConfig !== undefined,
    customModelCount: providerConfig?.models?.length ?? 0,
    overrideCount: Object.keys(providerConfig?.modelOverrides ?? {}).length,
    ...(auth?.preview === undefined ? {} : { authPreview: auth.preview }),
    ...(auth?.accountLabel === undefined ? {} : { authAccountLabel: auth.accountLabel }),
    ...(auth?.expiresAt === undefined ? {} : { authExpiresAt: auth.expiresAt }),
  };
}

export async function listProviders(deps: ProviderDeps): Promise<ListProvidersResponse> {
  const models = deps.models();
  const runtime = deps.runtime?.();
  const config = runtime?.config();
  const providers = await Promise.all(
    models
      .getProviders()
      .map((provider) => summarizeProvider(deps, provider, { models, runtime, config })),
  );
  return { providers, diagnostics: [...(runtime?.configDiagnostics() ?? [])] };
}

export async function listModels(
  deps: ProviderDeps,
  opts?: {
    readonly provider?: string;
    readonly available?: boolean;
  },
): Promise<ListModelsResponse> {
  const models = deps.models();
  const [catalog, availableModels] = await Promise.all([
    Promise.resolve(models.getModels(opts?.provider)),
    models.getAvailable(opts?.provider),
  ]);
  const availableKeys = new Set(availableModels.map((model) => `${model.provider}\0${model.id}`));
  const config = deps.runtime?.().config();
  const items: ModelInfo[] = [];
  for (const model of catalog) {
    const available = availableKeys.has(`${model.provider}\0${model.id}`);
    if (opts?.available !== undefined && available !== opts.available) continue;
    items.push({
      provider: model.provider,
      id: model.id,
      name: model.name,
      api: model.api,
      reasoning: model.reasoning,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      cost: model.cost,
      available,
      input: [...model.input],
      supportedThinkingLevels: getSupportedThinkingLevels(model),
      isCustom:
        config?.providers[model.provider]?.models?.some((entry) => entry.id === model.id) ?? false,
      hasOverride: config?.providers[model.provider]?.modelOverrides?.[model.id] !== undefined,
    });
  }
  return { models: items };
}

function optionalObject(value: object | undefined): Record<string, unknown> | undefined {
  return value === undefined ? undefined : { ...value };
}

function toModelDetail(
  model: Model<Api>,
  available: boolean,
  config: ProviderConfig | undefined,
  builtin: boolean,
): ModelDetail {
  const custom = config?.models?.find((entry) => entry.id === model.id);
  const override = config?.modelOverrides?.[model.id];
  const reference = getBuiltinProviderInfo(model.provider)?.models.find(
    (candidate) => candidate.id === model.id,
  );
  const isCustom = custom !== undefined;
  const baseline = !isCustom && builtin ? reference?.thinkingLevelMap : undefined;
  const ownMap = isCustom ? custom.thinkingLevelMap : override?.thinkingLevelMap;
  const headers = redactHeaders(model.headers ?? custom?.headers ?? override?.headers);
  const redactedOverride =
    override === undefined
      ? undefined
      : {
          ...override,
          ...(override.headers === undefined ? {} : { headers: redactHeaders(override.headers) }),
        };
  const compat = optionalObject(model.compat);
  const promptCache = optionalObject(model.promptCache);
  const inputLimits = optionalObject(model.inputLimits);
  const samplingParams = optionalObject(model.samplingParams);
  const samplingParamsByThinkingLevel = optionalObject(model.samplingParamsByThinkingLevel);
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl: model.baseUrl,
    reasoning: model.reasoning,
    input: [...model.input],
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    cost: model.cost,
    available,
    isCustom,
    isBuiltin: builtin && reference !== undefined && !isCustom,
    hasOverride: override !== undefined,
    supportedThinkingLevels: getSupportedThinkingLevels(model),
    thinkingLevels: decodeThinkingLevelConfig(model.thinkingLevelMap, baseline, ownMap),
    ...(headers === undefined ? {} : { headers }),
    ...(compat === undefined ? {} : { compat }),
    ...(promptCache === undefined ? {} : { promptCache }),
    ...(inputLimits === undefined ? {} : { inputLimits }),
    ...(samplingParams === undefined ? {} : { samplingParams }),
    ...(samplingParamsByThinkingLevel === undefined ? {} : { samplingParamsByThinkingLevel }),
    ...(redactedOverride === undefined ? {} : { override: redactedOverride }),
  };
}

export async function getProviderDetail(
  deps: ProviderDeps,
  providerId: string,
): Promise<ProviderDetailResponse> {
  const provider = providerOrThrow(deps.models(), providerId);
  const summary = await summarizeProvider(deps, provider);
  const config = deps.runtime?.().config().providers[providerId];
  const available = new Set(
    (await deps.models().getAvailable(providerId)).map((model) => model.id),
  );
  const rawModels = providerModels(provider);
  const models = rawModels.map((model) =>
    toModelDetail(model, available.has(model.id), config, isBuiltinProviderId(providerId)),
  );
  const apiKeyRef =
    config?.apiKey !== undefined && /^[$!]/.test(config.apiKey) ? config.apiKey : undefined;
  const configHeaders = redactHeaders(config?.headers);
  const endpoint = providerEndpoint(provider, config, rawModels);
  const connectionNote = describeProviderConnectionNote(endpoint.baseUrl, endpoint.api);
  const detail: ProviderDetail = {
    ...summary,
    ...endpoint,
    canSignOut: summary.authSource === "auth.json" || hasLiteralApiKey(config),
    ...(config === undefined
      ? {}
      : {
          config: {
            ...(config.name === undefined ? {} : { name: config.name }),
            ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
            ...(config.api === undefined ? {} : { api: config.api }),
            ...(config.authHeader === undefined ? {} : { authHeader: config.authHeader }),
            ...(config.oauth === undefined ? {} : { oauth: config.oauth }),
            hasApiKey: config.apiKey !== undefined,
            ...(apiKeyRef === undefined ? {} : { apiKeyRef }),
            ...(configHeaders === undefined ? {} : { headers: configHeaders }),
            ...(config.compat === undefined ? {} : { compat: { ...config.compat } }),
          },
        }),
    ...(connectionNote === undefined ? {} : { connectionNote }),
    models,
  };
  return { provider: detail };
}

export async function getProviderCatalog(deps: ProviderDeps): Promise<ProviderCatalogResponse> {
  const summaries = new Map((await listProviders(deps)).providers.map((item) => [item.id, item]));
  const config = deps.runtime?.().config();
  const providers = getBuiltinProviderIds().map((id) => {
    const info = getBuiltinProviderInfo(id);
    const summary: ProviderSummary | undefined = summaries.get(id);
    const provider = deps.models().getProvider(id);
    return {
      id,
      name: info?.name ?? provider?.name ?? id,
      ...(info?.baseUrl === undefined ? {} : { baseUrl: info.baseUrl }),
      apis: [...(info?.apis ?? [])],
      modelCount: info?.models.length ?? 0,
      configured: summary?.configured ?? false,
      hasConfigOverride: config?.providers[id] !== undefined,
      authMethods: summary?.authMethods ?? {
        apiKey: provider?.auth.apiKey !== undefined,
        apiKeyLogin: provider?.auth.apiKey?.login !== undefined,
        oauth: provider?.auth.oauth !== undefined,
        ...(provider?.auth.oauth?.name === undefined
          ? {}
          : { oauthName: provider.auth.oauth.name }),
        ...(provider?.auth.oauth?.loginLabel === undefined
          ? {}
          : { oauthLabel: provider.auth.oauth.loginLabel }),
      },
    };
  });
  return {
    providers,
    supportedApis: [...SUPPORTED_CHAT_APIS],
    compatSchemas: Object.fromEntries(
      SUPPORTED_CHAT_APIS.map((api) => [
        api,
        compatFieldsForApi(api).map((field) => ({
          key: field.key,
          kind: field.kind,
          ...(field.options === undefined ? {} : { options: [...field.options] }),
          ...(field.note === undefined ? {} : { note: field.note }),
        })),
      ]),
    ),
  };
}

export async function matchBuiltinModel(
  deps: ProviderDeps,
  providerId: string,
  modelId: string,
  input: BuiltinModelMatchRequest = {},
): Promise<BuiltinModelMatchResponse> {
  const model = modelOrThrow(deps, providerId, modelId);
  const config = deps.runtime?.().config().providers[providerId];
  const current =
    config?.models?.find((entry) => entry.id === modelId) ??
    config?.modelOverrides?.[modelId] ??
    model;
  const candidates = matchBuiltinModels(input.query ?? modelId, model.api, input.limit ?? 10).map(
    (match) => ({
      providerId: match.providerId,
      modelId: match.model.id,
      name: match.model.name,
      api: match.model.api,
      reasoning: match.model.reasoning,
      contextWindow: match.model.contextWindow,
      maxTokens: match.model.maxTokens,
      input: [...match.model.input],
      tier: match.tier,
      diffs: computeBuiltinFieldDiffs(current, match.model, model.api).map((diff) => ({
        ...diff,
        value: diff.value ?? null,
      })),
    }),
  );
  return { candidates };
}

export function findAffectedModelRoles(
  deps: ProviderDeps,
  providerId: string,
  action: AffectedRoleAction,
  modelId?: string,
): AffectedModelReference[] {
  const store = deps.store?.();
  if (store === undefined) return [];
  const models = deps.models();
  const settingsModels = readEngineSettings(store).models;
  const profiles = readModelProfiles(store).profiles;
  const affected: AffectedModelReference[] = [];

  const inspect = (
    role: AffectedModelRole,
    target: string,
    label: string,
    choice: ModelChoice | undefined,
  ): void => {
    if (choice === undefined || choice.provider !== providerId) return;
    if (modelId !== undefined && choice.modelId !== modelId) return;
    const ref = `${choice.provider}/${choice.modelId}`;
    const stillExists = models.getModel(choice.provider, choice.modelId) !== undefined;
    let message: string;
    if (!stillExists) {
      message = `${label} references ${ref}, which is no longer available`;
    } else if (action === "provider_deleted") {
      message = `${label} references ${ref}, whose provider override was removed`;
    } else if (action === "model_deleted") {
      message = `${label} references ${ref}, whose model override was removed`;
    } else if (action === "provider_updated") {
      message = `${label} uses updated provider "${providerId}" (${ref})`;
    } else {
      message = `${label} uses updated model ${ref}`;
    }
    affected.push({
      role,
      target,
      provider: choice.provider,
      modelId: choice.modelId,
      message,
    });
  };

  inspect("router", "settings.models.router", "Router model", settingsModels?.router);
  inspect("worker", "settings.models.worker", "Worker model", settingsModels?.worker);
  inspect("dreamer", "settings.models.dreamer", "Dreamer model", settingsModels?.dreamer);
  for (const profile of profiles) {
    inspect("profile", `profile:${profile.id}`, `Profile "${profile.id}"`, profile.model);
  }
  return affected;
}
