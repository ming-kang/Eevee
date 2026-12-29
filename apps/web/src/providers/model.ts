import {
  type BuiltinModelCandidate,
  type CompatFieldInfo,
  deepEqualJson,
  type ModelDetail,
  type PartialModelCostPayload,
  type ProviderDetail,
  THINKING_LEVELS,
  type ThinkingLevelConfig,
  type UpsertProviderModelRequest,
} from "@eevee/protocol";
import {
  checkId,
  checkUrl,
  compatDraft,
  compatValues,
  headerRows,
  headerValues,
  jsonObject,
} from "./fields.ts";
import type { Labels } from "./labels.ts";

type Provider = Pick<ProviderDetail, "api" | "baseUrl" | "config">;
export const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const;
export const ADVANCED_FIELDS = [
  "inputLimits",
  "promptCache",
  "samplingParams",
  "samplingParamsByThinkingLevel",
] as const;

export function modelDefaults(provider: Provider, model?: ModelDetail) {
  const fallback = model?.isCustom ? provider.config : provider;
  return {
    api: provider.config?.api ?? fallback?.api,
    baseUrl: provider.config?.baseUrl ?? fallback?.baseUrl,
  };
}

function ownCompat(provider: Provider, model?: ModelDetail): Record<string, unknown> {
  if (!model) return {};
  if (!model.isCustom)
    return (model.override as { compat?: Record<string, unknown> } | undefined)?.compat ?? {};
  const inherited: Record<string, unknown> = provider.config?.compat ?? {};
  return Object.fromEntries(
    Object.entries(model.compat ?? {}).filter(
      ([key, value]) => !deepEqualJson(value, inherited[key]),
    ),
  );
}

export function inheritedCompat(provider: Provider, model?: ModelDetail) {
  if (!model) return provider.config?.compat;
  const own = ownCompat(provider, model);
  return Object.fromEntries(
    Object.entries(model.compat ?? {}).filter(([key]) => !Object.hasOwn(own, key)),
  );
}

export function thinkingRules(map?: Record<string, unknown>): ThinkingLevelConfig {
  return Object.fromEntries(
    THINKING_LEVELS.map((level) => {
      const value = map?.[level];
      const extended = level === "xhigh" || level === "max";
      const enabled = extended ? typeof value === "string" : value !== null;
      return [
        level,
        { enabled, mappedTo: typeof value === "string" && value !== level ? value : undefined },
      ];
    }),
  ) as ThinkingLevelConfig;
}

function costFields(cost?: PartialModelCostPayload) {
  return Object.fromEntries(
    COST_FIELDS.map((key) => [key, cost?.[key]?.toString() ?? ""]),
  ) as Record<(typeof COST_FIELDS)[number], string>;
}

export function modelDraft(provider: Provider, model?: ModelDetail) {
  const defaults = modelDefaults(provider, model);
  return {
    id: model?.id ?? "",
    name: model?.name ?? "",
    api: model?.isCustom && model.api !== defaults.api ? model.api : "",
    baseUrl: model?.isCustom && model.baseUrl !== defaults.baseUrl ? model.baseUrl : "",
    contextWindow: model?.contextWindow.toString() ?? "",
    maxTokens: model?.maxTokens.toString() ?? "",
    input: model?.input ?? (["text"] as ModelDetail["input"]),
    reasoning: model?.reasoning ?? false,
    thinkingLevels: model?.thinkingLevels,
    cost: costFields(model?.cost),
    headers: headerRows(model?.headers),
    compat: compatDraft(ownCompat(provider, model)),
    advanced: Object.fromEntries(
      ADVANCED_FIELDS.map((key) => [key, JSON.stringify(model?.[key], null, 2) ?? ""]),
    ) as Record<(typeof ADVANCED_FIELDS)[number], string>,
  };
}
export type ModelDraft = ReturnType<typeof modelDraft>;

export function applyCandidate(
  draft: ModelDraft,
  candidate: BuiltinModelCandidate,
  api: string | undefined,
): ModelDraft {
  const next = {
    ...draft,
    name: candidate.name,
    contextWindow: String(candidate.contextWindow),
    maxTokens: String(candidate.maxTokens),
    input: candidate.input,
    reasoning: candidate.reasoning,
    advanced: { ...draft.advanced },
  };
  for (const { field, applicable, value } of candidate.diffs) {
    if (!applicable || value == null) continue;
    if ((field === "compat" || field === "thinkingLevelMap") && api !== candidate.api) continue;
    switch (field) {
      case "cost":
        next.cost = costFields(value as PartialModelCostPayload);
        break;
      case "thinkingLevelMap":
        next.thinkingLevels = thinkingRules(value as Record<string, unknown>);
        break;
      case "compat":
        next.compat = compatDraft(value as Record<string, unknown>);
        break;
      case "inputLimits":
      case "promptCache":
      case "samplingParams":
      case "samplingParamsByThinkingLevel":
        next.advanced[field] = JSON.stringify(value, null, 2);
        break;
    }
  }
  return next;
}

export function modelPatch(
  draft: ModelDraft,
  provider: Provider,
  model: ModelDetail | undefined,
  schema: CompatFieldInfo[],
  t: Labels,
): UpsertProviderModelRequest {
  const initial = modelDraft(provider, model);
  const patch: UpsertProviderModelRequest = model ? {} : { id: checkId(draft.id, t) };
  if (draft.name.trim() !== initial.name) patch.name = draft.name.trim() || null;
  if (!model || model.isCustom) {
    const defaults = modelDefaults(provider, model);
    const url = checkUrl(draft.baseUrl, !defaults.baseUrl, t);
    if (!draft.api && !defaults.api) throw new Error(t.badApi);
    if (draft.api !== initial.api) patch.api = draft.api || null;
    if (url !== initial.baseUrl) patch.baseUrl = url || null;
  }
  for (const key of ["contextWindow", "maxTokens"] as const) {
    if (draft[key] === initial[key]) continue;
    const value = draft[key].trim() ? Number(draft[key]) : null;
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0))
      throw new Error(`${t[key]} · ${t.badTokens}`);
    patch[key] = value;
  }
  if (!draft.input.length) throw new Error(t.chooseType);
  if (!deepEqualJson(draft.input, initial.input)) patch.input = draft.input;
  if (draft.reasoning !== initial.reasoning) patch.reasoning = draft.reasoning;
  if (!deepEqualJson(draft.thinkingLevels, initial.thinkingLevels))
    patch.thinkingLevels = draft.thinkingLevels ?? null;
  if (!model || !deepEqualJson(draft.cost, initial.cost)) {
    const custom = !model || model.isCustom;
    const cost: PartialModelCostPayload = {
      ...(custom
        ? model?.cost
        : (model.override as { cost?: PartialModelCostPayload } | undefined)?.cost),
    };
    for (const key of COST_FIELDS) {
      if (!custom && draft.cost[key] === initial.cost[key]) continue;
      const value = Number(draft.cost[key].trim());
      if (!Number.isFinite(value) || value < 0) throw new Error(`${t[key]} · ${t.badCost}`);
      cost[key] = value;
    }
    patch.cost = cost;
  }
  const headers = headerValues(draft.headers, model?.headers, t);
  if (!deepEqualJson(headers, model?.headers ?? {}))
    patch.headers = Object.keys(headers).length ? headers : null;
  const compat = compatValues(draft.compat, schema, t);
  if (!deepEqualJson(compat, ownCompat(provider, model)))
    patch.compat = Object.keys(compat).length ? compat : null;
  for (const key of ADVANCED_FIELDS) {
    if (draft.advanced[key] === initial.advanced[key]) continue;
    const value = jsonObject(draft.advanced[key], t[key], t);
    if (!deepEqualJson(value ?? undefined, model?.[key])) patch[key] = value;
  }
  return patch;
}
