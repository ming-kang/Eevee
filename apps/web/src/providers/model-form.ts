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
import { FieldErrors } from "../form-errors.ts";
import { type LocaleKey, type Translate, translate } from "../i18n-core.ts";
import {
  headerRows,
  headerValues,
  jsonObject,
  jsonText,
  providerBaseUrlError,
} from "../provider-form.ts";
import { buildCompatPayload, compatDraftFrom } from "./compat-draft.ts";

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

type ProviderContext = Pick<ProviderDetail, "api" | "baseUrl" | "config">;

export function modelProviderDefaults(provider?: ProviderContext, model?: ModelDetail) {
  const defaults = model?.isCustom ? provider?.config : provider;
  return {
    api: provider?.config?.api ?? defaults?.api ?? "",
    baseUrl: provider?.config?.baseUrl ?? defaults?.baseUrl ?? "",
  };
}

function ownCompat(
  model: ModelDetail | undefined,
  providerCompat: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  if (!model) return {};
  if (!model.isCustom) {
    const override = model.override as Record<string, unknown> | undefined;
    return { ...((override?.compat as Record<string, unknown> | undefined) ?? {}) };
  }
  return Object.fromEntries(
    Object.entries(model.compat ?? {}).filter(
      ([key, value]) => !deepEqualJson(value, providerCompat[key]),
    ),
  );
}

export function inheritedCompat(
  model: ModelDetail | undefined,
  provider?: ProviderContext,
): Record<string, unknown> {
  if (!model) return { ...(provider?.config?.compat ?? {}) };
  const own = new Set(Object.keys(ownCompat(model, provider?.config?.compat ?? {})));
  return Object.fromEntries(Object.entries(model.compat ?? {}).filter(([key]) => !own.has(key)));
}

export function modelFields(model?: ModelDetail, provider?: ProviderContext) {
  const defaults = modelProviderDefaults(provider, model);
  const editable = !model || model.isCustom;
  return {
    id: model?.id ?? "",
    name: model?.name ?? "",
    api: editable && model && model.api !== defaults.api ? model.api : "",
    baseUrl: editable && model && model.baseUrl !== defaults.baseUrl ? model.baseUrl : "",
    contextWindow: model?.contextWindow.toString() ?? "",
    maxTokens: model?.maxTokens.toString() ?? "",
    input: model?.input ?? (["text"] as ModelDetail["input"]),
    reasoning: model?.reasoning ?? false,
    cost: {
      input: model?.cost.input.toString() ?? "",
      output: model?.cost.output.toString() ?? "",
      cacheRead: model?.cost.cacheRead.toString() ?? "",
      cacheWrite: model?.cost.cacheWrite.toString() ?? "",
      imageOutput: model?.cost.imageOutput?.toString() ?? "",
    },
    thinkingLevels: model?.thinkingLevels,
    compat: compatDraftFrom(ownCompat(model, provider?.config?.compat ?? {})),
    headers: headerRows(model?.headers),
    advanced: {
      inputLimits: jsonText(model?.inputLimits),
      promptCache: jsonText(model?.promptCache),
      samplingParams: jsonText(model?.samplingParams),
      samplingParamsByThinkingLevel: jsonText(model?.samplingParamsByThinkingLevel),
    },
  };
}

export function emptyThinkingLevels(): ThinkingLevelConfig {
  return Object.fromEntries(
    THINKING_LEVELS.map((level) => [level, { enabled: level !== "xhigh" && level !== "max" }]),
  ) as ThinkingLevelConfig;
}

function thinkingLevelsFromMap(map: unknown, base?: ThinkingLevelConfig): ThinkingLevelConfig {
  const source = (map ?? {}) as Partial<Record<keyof ThinkingLevelConfig, unknown>>;
  const levels = base ?? emptyThinkingLevels();
  return Object.fromEntries(
    THINKING_LEVELS.map((level) => {
      const raw = source[level];
      const extended = level === "xhigh" || level === "max";
      const enabled = extended ? typeof raw === "string" : raw !== null && raw !== undefined;
      const mappedTo = typeof raw === "string" && raw !== "" && raw !== level ? raw : undefined;
      return [level, { ...levels[level], enabled, mappedTo, inherited: false }];
    }),
  ) as ThinkingLevelConfig;
}

export function matchModelFields(
  fields: ReturnType<typeof modelFields>,
  candidate: BuiltinModelCandidate,
) {
  const next = {
    ...fields,
    name: candidate.name,
    contextWindow: String(candidate.contextWindow),
    maxTokens: String(candidate.maxTokens),
    input: candidate.input,
    reasoning: candidate.reasoning,
  };
  for (const diff of candidate.diffs) {
    if (!diff.applicable) continue;
    switch (diff.field) {
      case "cost": {
        const cost = (diff.value ?? {}) as Record<string, number | undefined>;
        next.cost = {
          input: cost.input?.toString() ?? "",
          output: cost.output?.toString() ?? "",
          cacheRead: cost.cacheRead?.toString() ?? "",
          cacheWrite: cost.cacheWrite?.toString() ?? "",
          imageOutput: cost.imageOutput?.toString() ?? "",
        };
        break;
      }
      case "thinkingLevelMap":
        next.thinkingLevels = thinkingLevelsFromMap(diff.value, next.thinkingLevels);
        break;
      case "compat":
        next.compat = compatDraftFrom((diff.value as Record<string, unknown>) ?? {});
        break;
      case "inputLimits":
      case "promptCache":
      case "samplingParams":
      case "samplingParamsByThinkingLevel":
        next.advanced = {
          ...next.advanced,
          [diff.field]: jsonText(diff.value as Record<string, unknown> | undefined),
        };
        break;
    }
  }
  return next;
}

export const ADVANCED_LABELS = {
  samplingParams: "Sampling params",
  samplingParamsByThinkingLevel: "Sampling params by thinking level",
  promptCache: "Prompt cache",
  inputLimits: "Input limits",
} as const satisfies Partial<Record<keyof UpsertProviderModelRequest, LocaleKey>>;

export type AdvancedField = keyof typeof ADVANCED_LABELS;

export const ADVANCED_FIELDS = Object.keys(ADVANCED_LABELS) as AdvancedField[];

const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const;

function parseCost(
  text: string,
  key: (typeof COST_FIELDS)[number],
  label: string,
  t: Translate,
): number {
  if (!text.trim()) return 0;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0)
    throw new FieldErrors({
      [`cost-${key}`]: t("{label} must be a valid number.", { label: `${label} · ${key}` }),
    });
  return value;
}

export function modelPatch(
  fields: ReturnType<typeof modelFields>,
  model?: ModelDetail,
  context: {
    provider?: ProviderContext;
    compatFields?: readonly CompatFieldInfo[];
    t?: Translate;
  } = {},
): UpsertProviderModelRequest {
  const t = context.t ?? translate.bind(undefined, "en");
  if (!model && !fields.id.trim()) throw new FieldErrors({ modelId: t("Model ID is required.") });
  const initial = modelFields(model, context.provider);
  const isCustom = !model || model.isCustom;
  const request: UpsertProviderModelRequest = model ? {} : { id: fields.id.trim() };
  if (fields.name.trim() !== initial.name) request.name = fields.name.trim() || null;
  for (const key of ["contextWindow", "maxTokens"] as const) {
    if (fields[key] !== initial[key]) {
      const value = fields[key] === "" ? null : Number(fields[key]);
      if (value !== null && (!Number.isSafeInteger(value) || value <= 0))
        throw new FieldErrors({ [key]: t("Token counts must be positive integers.") });
      request[key] = value;
    }
  }
  if (isCustom) {
    const defaults = modelProviderDefaults(context.provider, model);
    if (fields.api.trim() !== initial.api) request.api = fields.api.trim() || null;
    if (fields.baseUrl.trim() !== initial.baseUrl) {
      const error = providerBaseUrlError(fields.baseUrl, !defaults.baseUrl, t);
      if (error) throw new FieldErrors({ baseUrl: error });
      request.baseUrl = fields.baseUrl.trim() || null;
    }
  }
  if (!deepEqualJson(fields.input, initial.input)) {
    if (!fields.input.length)
      throw new FieldErrors({ input: t("Select at least one input type.") });
    request.input = fields.input;
  }
  if (fields.reasoning !== initial.reasoning) request.reasoning = fields.reasoning;
  if (!deepEqualJson(fields.thinkingLevels, initial.thinkingLevels))
    request.thinkingLevels = fields.thinkingLevels ?? null;

  const costLabel = t("Cost");
  const parseCostFields = (source: typeof fields.cost, onlyChanged: boolean) => {
    const cost: PartialModelCostPayload = {};
    for (const key of COST_FIELDS) {
      if (onlyChanged && source[key] === initial.cost[key]) continue;
      cost[key] = parseCost(source[key], key, costLabel, t);
    }
    return cost;
  };
  if (isCustom) {
    const cost = parseCostFields(fields.cost, false);
    if (!model || !deepEqualJson(cost, parseCostFields(initial.cost, false))) request.cost = cost;
  } else {
    const cost = parseCostFields(fields.cost, true);
    if (Object.keys(cost).length) request.cost = cost;
  }

  const compat = buildCompatPayload(fields.compat, context.compatFields ?? [], t);
  const initialCompat = buildCompatPayload(initial.compat, context.compatFields ?? [], t);
  if (!deepEqualJson(compat, initialCompat)) request.compat = compat;

  const headers = headerValues(fields.headers, t, model?.headers);
  if (!deepEqualJson(headers, headerValues(initial.headers, t, model?.headers)))
    request.headers = headers;

  for (const key of ADVANCED_FIELDS) {
    const parsed = jsonObject(fields.advanced[key], t(ADVANCED_LABELS[key]));
    if (!deepEqualJson(parsed ?? undefined, model?.[key])) request[key] = parsed;
  }
  return request;
}
