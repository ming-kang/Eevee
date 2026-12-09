import { isDeepStrictEqual } from "node:util";
import type { Api, KnownApi, Model, ModelCost, Provider } from "@earendil-works/pi-ai";
import {
  builtinProviders,
  getBuiltinModels,
  getBuiltinProviders,
} from "@earendil-works/pi-ai/providers/all";
import { CompatSchemasByApi } from "@earendil-works/pi-ai/providers/compat-schema";
import {
  providerBaseUrlPlaceholder as baseUrlPlaceholder,
  type ConnectionNote,
  describeProviderConnectionNote,
  validateProviderBaseUrl as validateBaseUrl,
} from "@eevee/protocol";
import type { ModelEntryConfig, ModelOverrideConfig } from "./model-config.ts";
import { CHAT_API_STREAMS } from "./provider-composer.ts";

export { baseUrlPlaceholder, validateBaseUrl };

export const SUPPORTED_CHAT_APIS: readonly KnownApi[] = Object.freeze(
  Object.keys(CHAT_API_STREAMS) as KnownApi[],
);

export type BuiltinProviderInfo = {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly models: readonly Model<KnownApi>[];
  readonly apis: readonly string[];
};

let cachedBuiltinProviderIds: readonly string[] | undefined;
let cachedBuiltinProviderIdSet: ReadonlySet<string> | undefined;
let cachedBuiltinProviderMap: ReadonlyMap<string, Provider> | undefined;
const cachedBuiltinProviderInfo = new Map<string, BuiltinProviderInfo | null>();
const cachedCompatFields = new Map<string, readonly CompatFieldInfo[]>();

type IndexedBuiltinModel = {
  readonly model: Model<KnownApi>;
  readonly providerId: string;
  readonly idLower: string;
  readonly nameLower: string;
  readonly normalizedId: string;
  readonly normalizedName: string;
};

let cachedIndexedBuiltinModels: readonly IndexedBuiltinModel[] | undefined;

function getIndexedBuiltinModels(): readonly IndexedBuiltinModel[] {
  if (cachedIndexedBuiltinModels !== undefined) return cachedIndexedBuiltinModels;
  const entries: IndexedBuiltinModel[] = [];
  for (const providerId of getBuiltinProviders()) {
    const models = getBuiltinModels(providerId) as Model<KnownApi>[];
    for (const model of models) {
      entries.push({
        model,
        providerId,
        idLower: model.id.toLowerCase(),
        nameLower: model.name.toLowerCase(),
        normalizedId: normalizedModelName(model.id),
        normalizedName: normalizedModelName(model.name),
      });
    }
  }
  cachedIndexedBuiltinModels = entries;
  return entries;
}

export function getBuiltinProviderIds(): readonly string[] {
  if (cachedBuiltinProviderIds === undefined) {
    cachedBuiltinProviderIds = [
      ...new Set([...getBuiltinProviders(), ...builtinProviders().map((provider) => provider.id)]),
    ];
    cachedBuiltinProviderIdSet = new Set(cachedBuiltinProviderIds);
  }
  return cachedBuiltinProviderIds;
}

export function isBuiltinProviderId(id: string): boolean {
  if (cachedBuiltinProviderIdSet === undefined) getBuiltinProviderIds();
  return cachedBuiltinProviderIdSet?.has(id) ?? false;
}

export function getBuiltinProviderInfo(id: string): BuiltinProviderInfo | undefined {
  const cached = cachedBuiltinProviderInfo.get(id);
  if (cached !== undefined) return cached ?? undefined;
  if (cachedBuiltinProviderMap === undefined) {
    cachedBuiltinProviderMap = new Map(builtinProviders().map((entry) => [entry.id, entry]));
  }
  const provider = cachedBuiltinProviderMap.get(id);
  if (!provider) {
    cachedBuiltinProviderInfo.set(id, null);
    return undefined;
  }
  const models = getBuiltinModels(
    id as Parameters<typeof getBuiltinModels>[0],
  ) as Model<KnownApi>[];
  const info: BuiltinProviderInfo = {
    id: provider.id,
    name: provider.name,
    ...(provider.baseUrl === undefined ? {} : { baseUrl: provider.baseUrl }),
    models,
    apis: [...new Set(models.map((model) => model.api))],
  };
  cachedBuiltinProviderInfo.set(id, info);
  return info;
}

export function describeConnectionUrl(
  api: string | undefined,
  baseUrl: string | undefined,
): ConnectionNote | undefined {
  return describeProviderConnectionNote(baseUrl, api);
}

export type CompatFieldInfo = {
  readonly key: string;
  readonly kind: "boolean" | "enum" | "number" | "stringMap" | "json";
  readonly options?: readonly string[];
  readonly note?: string;
};

type JsonSchemaShape = {
  readonly type?: string;
  readonly const?: unknown;
  readonly anyOf?: readonly JsonSchemaShape[];
  readonly properties?: Readonly<Record<string, JsonSchemaShape>>;
  readonly patternProperties?: Readonly<Record<string, JsonSchemaShape>>;
  readonly description?: string;
};

function enumOptions(schema: JsonSchemaShape): readonly string[] | undefined {
  const choices = schema.anyOf ?? [schema];
  const values = choices.map((choice) => choice.const);
  return values.length > 0 && values.every((value) => typeof value === "string")
    ? (values as string[])
    : undefined;
}

export function compatFieldsForApi(api: string): readonly CompatFieldInfo[] {
  const cached = cachedCompatFields.get(api);
  if (cached !== undefined) return cached;
  const schema = (CompatSchemasByApi as Readonly<Record<string, JsonSchemaShape>>)[api];
  if (!schema?.properties) {
    cachedCompatFields.set(api, []);
    return [];
  }
  const fields = Object.entries(schema.properties).map(([key, field]) => {
    const options = enumOptions(field);
    const kind: CompatFieldInfo["kind"] = options
      ? "enum"
      : field.type === "boolean"
        ? "boolean"
        : field.type === "number" || field.type === "integer"
          ? "number"
          : field.type === "object" && field.patternProperties
            ? "stringMap"
            : "json";
    return {
      key,
      kind,
      ...(options ? { options } : {}),
      ...(field.description ? { note: field.description } : {}),
    };
  });
  cachedCompatFields.set(api, fields);
  return fields;
}

export type BuiltinModelMatch = {
  readonly model: Model<KnownApi>;
  readonly providerId: string;
  readonly tier: "exact" | "normalized" | "fuzzy";
  readonly score: number;
};

function normalizedModelName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function fuzzyScore(query: string, candidate: string): number {
  if (!query) return 0;
  if (candidate === query) return 10_000;
  const substring = candidate.indexOf(query);
  if (substring >= 0) return 5_000 - substring * 10 - (candidate.length - query.length);
  let queryIndex = 0;
  let gaps = 0;
  let previous = -2;
  for (let index = 0; index < candidate.length && queryIndex < query.length; index++) {
    if (candidate[index] !== query[queryIndex]) continue;
    if (previous !== index - 1) gaps++;
    previous = index;
    queryIndex++;
  }
  return queryIndex === query.length ? 1_000 - gaps * 20 - candidate.length : 0;
}

export function matchBuiltinModels(
  query: string,
  preferredApi?: string,
  max = 10,
): readonly BuiltinModelMatch[] {
  if (max <= 0) return [];
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  const normalized = normalizedModelName(trimmed);
  const matches: BuiltinModelMatch[] = [];

  for (const entry of getIndexedBuiltinModels()) {
    const tier =
      entry.idLower === lower || entry.nameLower === lower
        ? "exact"
        : entry.normalizedId === normalized || entry.normalizedName === normalized
          ? "normalized"
          : "fuzzy";
    const score = Math.max(
      fuzzyScore(lower, entry.idLower),
      fuzzyScore(lower, entry.nameLower),
      fuzzyScore(normalized, entry.normalizedId),
    );
    if (tier === "fuzzy" && score <= 0) continue;
    matches.push({
      model: entry.model,
      providerId: entry.providerId,
      tier,
      score: score + (entry.model.api === preferredApi ? 100 : 0),
    });
  }

  const tierRank = { exact: 0, normalized: 1, fuzzy: 2 };
  return matches
    .sort(
      (left, right) =>
        tierRank[left.tier] - tierRank[right.tier] ||
        right.score - left.score ||
        left.model.id.localeCompare(right.model.id),
    )
    .slice(0, max);
}

export type BuiltinFieldDiff = {
  readonly field: string;
  readonly applicable: boolean;
  readonly checked: boolean;
  readonly same: boolean;
  readonly currentText: string;
  readonly referenceText: string;
  readonly value?: unknown;
};

function withoutCostTiers(cost: Partial<ModelCost> | undefined): Partial<ModelCost> | undefined {
  if (!cost) return undefined;
  return {
    ...(cost.input === undefined ? {} : { input: cost.input }),
    ...(cost.output === undefined ? {} : { output: cost.output }),
    ...(cost.cacheRead === undefined ? {} : { cacheRead: cost.cacheRead }),
    ...(cost.cacheWrite === undefined ? {} : { cacheWrite: cost.cacheWrite }),
    ...(cost.imageOutput === undefined ? {} : { imageOutput: cost.imageOutput }),
  };
}

function diffText(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

type BuiltinDiffField =
  | "name"
  | "reasoning"
  | "contextWindow"
  | "maxTokens"
  | "input"
  | "inputLimits"
  | "cost"
  | "promptCache"
  | "samplingParams"
  | "samplingParamsByThinkingLevel"
  | "thinkingLevelMap"
  | "compat";

const BUILTIN_DIFF_FIELDS: readonly BuiltinDiffField[] = [
  "name",
  "reasoning",
  "contextWindow",
  "maxTokens",
  "input",
  "inputLimits",
  "cost",
  "promptCache",
  "samplingParams",
  "samplingParamsByThinkingLevel",
  "thinkingLevelMap",
  "compat",
];

function diffFieldValue(
  model: Partial<Model<Api>> | ModelEntryConfig | ModelOverrideConfig | Model<Api>,
  field: BuiltinDiffField,
): unknown {
  switch (field) {
    case "cost":
      return withoutCostTiers(model.cost);
    case "name":
      return model.name;
    case "reasoning":
      return model.reasoning;
    case "contextWindow":
      return model.contextWindow;
    case "maxTokens":
      return model.maxTokens;
    case "input":
      return model.input;
    case "inputLimits":
      return model.inputLimits;
    case "promptCache":
      return model.promptCache;
    case "samplingParams":
      return model.samplingParams;
    case "samplingParamsByThinkingLevel":
      return model.samplingParamsByThinkingLevel;
    case "thinkingLevelMap":
      return model.thinkingLevelMap;
    case "compat":
      return model.compat;
  }
}

export function computeBuiltinFieldDiffs(
  current: Partial<Model<Api>> | ModelEntryConfig | ModelOverrideConfig,
  referenceModel: Model<Api>,
  effectiveApi: string,
): readonly BuiltinFieldDiff[] {
  return BUILTIN_DIFF_FIELDS.map((field) => {
    const apiSpecific = field === "thinkingLevelMap" || field === "compat";
    const applicable = !apiSpecific || effectiveApi === referenceModel.api;
    const currentValue = diffFieldValue(current, field);
    const referenceValue = diffFieldValue(referenceModel, field);
    const same = applicable && isDeepStrictEqual(currentValue, referenceValue);
    return {
      field,
      applicable,
      checked: applicable && !same && currentValue === undefined && referenceValue !== undefined,
      same,
      currentText: diffText(currentValue),
      referenceText: applicable ? diffText(referenceValue) : "",
      ...(applicable && referenceValue !== undefined ? { value: referenceValue } : {}),
    };
  });
}
