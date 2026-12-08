import type {
  AnyModel,
  Api,
  ClassifierApi,
  ClassifierModel,
  Model,
  ModelInputLimits,
  ProviderHeaders,
} from "@earendil-works/pi-ai";
import { isRecord } from "../shared/guards.ts";
import {
  type CompatConfig,
  type ModelEntryConfig,
  type ModelOverrideConfig,
  ModelsConfigError,
  type ProviderConfig,
} from "./model-config.ts";
import { normalizeThinkingLevelMapForRuntime } from "./thinking-map.ts";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 64_000;

const COMPAT_NESTED_KEYS = [
  "openRouterRouting",
  "vercelGatewayRouting",
  "chatTemplateKwargs",
  "chatTemplateArgs",
] as const;

export function isChatModel(model: AnyModel): model is Model<Api> {
  return model.type === undefined || model.type === "chat";
}

export function mergeHeaders(
  base: Readonly<Record<string, string>> | undefined,
  override: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined;
export function mergeHeaders(
  base: Readonly<ProviderHeaders> | undefined,
  override: Readonly<ProviderHeaders> | undefined,
): ProviderHeaders | undefined;
export function mergeHeaders(
  base: Readonly<ProviderHeaders> | undefined,
  override: Readonly<ProviderHeaders> | undefined,
): ProviderHeaders | undefined {
  if (!base && !override) return undefined;
  const merged: ProviderHeaders = { ...base };
  for (const [name, value] of Object.entries(override ?? {})) {
    const lower = name.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lower && existing !== name) delete merged[existing];
    }
    merged[name] = value;
  }
  return merged;
}

function mergeCompat(
  base: CompatConfig | undefined,
  override: CompatConfig | undefined,
): CompatConfig | undefined {
  if (!override) return base === undefined ? undefined : { ...base };
  if (!base) return { ...override };
  const merged: CompatConfig = { ...base, ...override };
  for (const key of COMPAT_NESTED_KEYS) {
    const baseValue = base[key];
    const overrideValue = override[key];
    if (isRecord(baseValue) || isRecord(overrideValue)) {
      merged[key] = {
        ...(isRecord(baseValue) ? baseValue : {}),
        ...(isRecord(overrideValue) ? overrideValue : {}),
      };
    }
  }
  return merged;
}

function mergeDefined<T extends object>(
  base: T | undefined,
  override: Partial<T> | undefined,
): T | undefined {
  if (!base && !override) return undefined;
  return { ...base, ...override } as T;
}

function mergeInputLimits(
  base: ModelInputLimits | undefined,
  override: ModelInputLimits | undefined,
): ModelInputLimits | undefined {
  if (!base && !override) return undefined;
  if (!base || !override) return structuredClone(base ?? override);
  const merged: ModelInputLimits = { ...base, ...override };
  if (base.images !== undefined || override.images !== undefined) {
    const images: NonNullable<ModelInputLimits["images"]> = {
      ...base.images,
      ...override.images,
    };
    if (base.images?.resize !== undefined || override.images?.resize !== undefined) {
      images.resize = {
        ...base.images?.resize,
        ...override.images?.resize,
      };
    }
    merged.images = images;
  }
  return merged;
}

function mergeSamplingByLevel(
  base: Model<Api>["samplingParamsByThinkingLevel"],
  override: Model<Api>["samplingParamsByThinkingLevel"],
): Model<Api>["samplingParamsByThinkingLevel"] {
  if (!base && !override) return undefined;
  const merged: Record<string, Record<string, unknown>> = {};
  for (const [level, params] of Object.entries(base ?? {})) {
    if (params) merged[level] = { ...params };
  }
  for (const [level, params] of Object.entries(override ?? {})) {
    if (params) merged[level] = { ...(merged[level] ?? {}), ...params };
  }
  return merged as Model<Api>["samplingParamsByThinkingLevel"];
}

export function entryEndpoint(
  entry: ModelEntryConfig,
  config: ProviderConfig,
  providerId: string,
  replaced: AnyModel | undefined,
): { api: string; baseUrl: string } {
  const api = entry.api ?? config.api ?? replaced?.api;
  if (api === undefined) {
    throw new ModelsConfigError(
      `providers.${providerId}.models`,
      `model "${entry.id}" has no api; set it on the entry or the provider`,
    );
  }
  const baseUrl = entry.baseUrl ?? config.baseUrl ?? replaced?.baseUrl;
  if (baseUrl === undefined) {
    throw new ModelsConfigError(
      `providers.${providerId}.models`,
      `model "${entry.id}" has no baseUrl; set it on the entry or the provider`,
    );
  }
  return { api, baseUrl };
}

function buildEntryModel(
  entry: ModelEntryConfig,
  config: ProviderConfig,
  providerId: string,
  replaced: AnyModel | undefined,
): Model<Api> {
  const { api, baseUrl } = entryEndpoint(entry, config, providerId, replaced);
  const thinkingLevelMap = normalizeThinkingLevelMapForRuntime(undefined, entry.thinkingLevelMap);
  const compat = mergeCompat(config.compat, entry.compat);
  return {
    id: entry.id,
    name: entry.name ?? entry.id,
    api,
    provider: providerId,
    baseUrl,
    reasoning: entry.reasoning ?? false,
    input: [...(entry.input ?? ["text"])],
    cost: entry.cost ?? { ...ZERO_COST },
    contextWindow: entry.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: entry.maxTokens ?? DEFAULT_MAX_TOKENS,
    ...(entry.inputLimits === undefined ? {} : { inputLimits: entry.inputLimits }),
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    ...(entry.promptCache === undefined ? {} : { promptCache: entry.promptCache }),
    ...(entry.samplingParams === undefined ? {} : { samplingParams: entry.samplingParams }),
    ...(entry.samplingParamsByThinkingLevel === undefined
      ? {}
      : { samplingParamsByThinkingLevel: entry.samplingParamsByThinkingLevel }),
    ...(compat === undefined ? {} : { compat: compat as Model<Api>["compat"] }),
  };
}

function applyModelOverride(model: AnyModel, override: ModelOverrideConfig): AnyModel {
  const inputLimits =
    override.inputLimits === undefined
      ? model.inputLimits
      : mergeInputLimits(model.inputLimits, override.inputLimits);
  const cost = override.cost === undefined ? model.cost : mergeDefined(model.cost, override.cost);
  const base: AnyModel = {
    ...model,
    ...(override.name === undefined ? {} : { name: override.name }),
    ...(override.input === undefined ? {} : { input: [...override.input] }),
    ...(inputLimits === undefined ? {} : { inputLimits }),
    ...(cost === undefined ? {} : { cost }),
  };
  if (!isChatModel(base)) {
    if (base.type === "classifier") {
      const compat = mergeCompat(base.compat as CompatConfig | undefined, override.compat);
      return {
        ...base,
        ...(override.contextWindow === undefined ? {} : { contextWindow: override.contextWindow }),
        ...(compat === undefined
          ? {}
          : { compat: compat as ClassifierModel<ClassifierApi>["compat"] }),
      };
    }
    return base;
  }
  const compat = mergeCompat(base.compat as CompatConfig | undefined, override.compat);
  const { thinkingLevelMap: baseThinkingLevelMap, ...baseWithoutThinkingMap } = base;
  const thinkingLevelMap =
    override.thinkingLevelMap === undefined
      ? baseThinkingLevelMap
      : normalizeThinkingLevelMapForRuntime(baseThinkingLevelMap, override.thinkingLevelMap);
  const promptCache =
    override.promptCache === undefined
      ? base.promptCache
      : mergeDefined(base.promptCache, override.promptCache);
  const samplingParams =
    override.samplingParams === undefined
      ? base.samplingParams
      : mergeDefined(base.samplingParams, override.samplingParams);
  const samplingParamsByThinkingLevel =
    override.samplingParamsByThinkingLevel === undefined
      ? base.samplingParamsByThinkingLevel
      : mergeSamplingByLevel(
          base.samplingParamsByThinkingLevel,
          override.samplingParamsByThinkingLevel,
        );
  return {
    ...baseWithoutThinkingMap,
    ...(override.reasoning === undefined ? {} : { reasoning: override.reasoning }),
    ...(override.contextWindow === undefined ? {} : { contextWindow: override.contextWindow }),
    ...(override.maxTokens === undefined ? {} : { maxTokens: override.maxTokens }),
    ...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
    ...(promptCache === undefined ? {} : { promptCache }),
    ...(samplingParams === undefined ? {} : { samplingParams }),
    ...(samplingParamsByThinkingLevel === undefined ? {} : { samplingParamsByThinkingLevel }),
    ...(compat === undefined ? {} : { compat: compat as Model<Api>["compat"] }),
  };
}

function applyProviderModelDefaults(model: AnyModel, config: ProviderConfig): AnyModel {
  if (config.baseUrl === undefined && config.compat === undefined) return model;
  const baseUrl = config.baseUrl ?? model.baseUrl;
  if (model.type === "image") {
    return baseUrl === model.baseUrl ? model : { ...model, baseUrl };
  }
  const compat =
    config.compat === undefined
      ? (model.compat as CompatConfig | undefined)
      : mergeCompat(model.compat as CompatConfig | undefined, config.compat);
  if (model.type === "classifier") {
    return {
      ...model,
      baseUrl,
      ...(compat === undefined
        ? {}
        : { compat: compat as ClassifierModel<ClassifierApi>["compat"] }),
    };
  }
  return {
    ...model,
    baseUrl,
    ...(compat === undefined ? {} : { compat: compat as Model<Api>["compat"] }),
  };
}

export function transformModels(
  baseModels: readonly AnyModel[],
  config: ProviderConfig,
  providerId: string,
): AnyModel[] {
  const out: AnyModel[] = baseModels.map((model) => applyProviderModelDefaults(model, config));

  const entries = config.models;
  const overrides = config.modelOverrides;
  if ((entries === undefined || entries.length === 0) && overrides === undefined) {
    return out;
  }

  let chatIndexById: Map<string, number> | undefined;
  if (entries !== undefined && entries.length > 0) {
    chatIndexById = new Map<string, number>();
    for (let i = 0; i < out.length; i++) {
      const model = out[i] as AnyModel;
      if (isChatModel(model) && !chatIndexById.has(model.id)) {
        chatIndexById.set(model.id, i);
      }
    }
    for (const entry of entries) {
      const index = chatIndexById.get(entry.id);
      const replaced = index !== undefined ? out[index] : undefined;
      const built = buildEntryModel(entry, config, providerId, replaced);
      if (index !== undefined) {
        out[index] = built;
      } else {
        chatIndexById.set(entry.id, out.length);
        out.push(built);
      }
    }
  }

  if (overrides !== undefined) {
    const anyIndexById = new Map<string, number>();
    for (let i = 0; i < out.length; i++) {
      const model = out[i] as AnyModel;
      if (!anyIndexById.has(model.id)) anyIndexById.set(model.id, i);
    }
    for (const [modelId, override] of Object.entries(overrides)) {
      const index = anyIndexById.get(modelId);
      if (index !== undefined) {
        const current = out[index];
        if (current !== undefined) out[index] = applyModelOverride(current, override);
      }
    }
  }

  return out;
}

export function sameModelArray(left: readonly AnyModel[], right: readonly AnyModel[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
