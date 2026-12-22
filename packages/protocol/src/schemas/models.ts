import {
  arr,
  bool,
  int,
  lit,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type Static,
  str,
  unknown,
} from "@earendil-works/pi-schema";
import { ApiProblemSchema, ModelChoiceSchema, ThinkingLevelSchema } from "./common.ts";

export const InputModalitiesSchema = arr(oneOf(["text", "image"]));
type ModelInputModalityPayload = Static<typeof InputModalitiesSchema>[number];

const CompatConfigSchema = map(unknown());
export type CompatConfig = Static<typeof CompatConfigSchema>;

const SamplingParamsSchema = map(unknown());
type SamplingParamsPayload = Static<typeof SamplingParamsSchema>;

const ThinkingLevelTargetSchema = nullable(str());

const ThinkingLevelMapSchema = obj({
  off: opt(ThinkingLevelTargetSchema),
  minimal: opt(ThinkingLevelTargetSchema),
  low: opt(ThinkingLevelTargetSchema),
  medium: opt(ThinkingLevelTargetSchema),
  high: opt(ThinkingLevelTargetSchema),
  xhigh: opt(ThinkingLevelTargetSchema),
  max: opt(ThinkingLevelTargetSchema),
});
type ThinkingLevelMapPayload = Static<typeof ThinkingLevelMapSchema>;

export const SamplingParamsByThinkingLevelSchema = obj({
  off: opt(SamplingParamsSchema),
  minimal: opt(SamplingParamsSchema),
  low: opt(SamplingParamsSchema),
  medium: opt(SamplingParamsSchema),
  high: opt(SamplingParamsSchema),
  xhigh: opt(SamplingParamsSchema),
  max: opt(SamplingParamsSchema),
});
type SamplingParamsByThinkingLevelPayload = Static<typeof SamplingParamsByThinkingLevelSchema>;

export const ModelPromptCacheSchema = obj(
  {
    short: opt(num()),
    long: opt(num()),
  },
  { open: true },
);
type ModelPromptCachePayload = Static<typeof ModelPromptCacheSchema>;

const ModelImageResizeOptionsSchema = obj(
  {
    maxWidth: opt(num()),
    maxHeight: opt(num()),
    maxBytes: opt(num()),
    jpegQuality: opt(num()),
  },
  { open: true },
);

const ModelImageInputLimitsSchema = obj(
  {
    resize: opt(ModelImageResizeOptionsSchema),
    maxPerMessage: opt(num()),
    maxPerRequest: opt(num()),
  },
  { open: true },
);

export const ModelInputLimitsSchema = obj(
  {
    maxRequestBytes: opt(num()),
    images: opt(ModelImageInputLimitsSchema),
  },
  { open: true },
);
type ModelInputLimitsPayload = Static<typeof ModelInputLimitsSchema>;

const ThinkingLevelRuleSchema = obj({
  enabled: bool(),
  mappedTo: opt(str()),
  inherited: opt(bool()),
});
export type ThinkingLevelRule = Static<typeof ThinkingLevelRuleSchema>;

export const ThinkingLevelConfigSchema = obj({
  off: ThinkingLevelRuleSchema,
  minimal: ThinkingLevelRuleSchema,
  low: ThinkingLevelRuleSchema,
  medium: ThinkingLevelRuleSchema,
  high: ThinkingLevelRuleSchema,
  xhigh: ThinkingLevelRuleSchema,
  max: ThinkingLevelRuleSchema,
});
export type ThinkingLevelConfig = Static<typeof ThinkingLevelConfigSchema>;

export const ModelsConfigDiagnosticSchema = obj({
  path: str(),
  message: str(),
  line: opt(int({ minimum: 1 })),
  column: opt(int({ minimum: 1 })),
});
export type ModelsConfigDiagnostic = Static<typeof ModelsConfigDiagnosticSchema>;

export const CompatFieldInfoSchema = obj({
  key: str({ minLength: 1 }),
  kind: oneOf(["boolean", "enum", "number", "stringMap", "json"]),
  options: opt(arr(str())),
  note: opt(str()),
});
export type CompatFieldInfo = Static<typeof CompatFieldInfoSchema>;

const MODEL_COST_RATE_FIELDS = {
  input: num(),
  output: num(),
  cacheRead: num(),
  cacheWrite: num(),
} as const;

const ModelCostTierSchema = obj({
  ...MODEL_COST_RATE_FIELDS,
  inputTokensAbove: num(),
});

export const ModelCostSchema = obj({
  ...MODEL_COST_RATE_FIELDS,
  imageOutput: opt(num()),
  tiers: opt(arr(ModelCostTierSchema)),
});
type ModelCostPayload = Static<typeof ModelCostSchema>;

export const PartialModelCostSchema = obj({
  input: opt(MODEL_COST_RATE_FIELDS.input),
  output: opt(MODEL_COST_RATE_FIELDS.output),
  cacheRead: opt(MODEL_COST_RATE_FIELDS.cacheRead),
  cacheWrite: opt(MODEL_COST_RATE_FIELDS.cacheWrite),
  imageOutput: opt(num()),
  tiers: opt(arr(ModelCostTierSchema)),
});
export type PartialModelCostPayload = Static<typeof PartialModelCostSchema>;

export const TokenCountSchema = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

const MODEL_COMMON_CONFIG_FIELDS = {
  name: opt(str({ minLength: 1 })),
  reasoning: opt(bool()),
  thinkingLevelMap: opt(ThinkingLevelMapSchema),
  input: opt(InputModalitiesSchema),
  inputLimits: opt(ModelInputLimitsSchema),
  promptCache: opt(ModelPromptCacheSchema),
  contextWindow: opt(TokenCountSchema),
  maxTokens: opt(TokenCountSchema),
  samplingParams: opt(SamplingParamsSchema),
  samplingParamsByThinkingLevel: opt(SamplingParamsByThinkingLevelSchema),
  headers: opt(map(str())),
  compat: opt(CompatConfigSchema),
} as const;

export const ModelEntryConfigSchema = obj(
  {
    id: str({ minLength: 1 }),
    api: opt(str({ minLength: 1 })),
    baseUrl: opt(str({ minLength: 1 })),
    ...MODEL_COMMON_CONFIG_FIELDS,
    cost: opt(ModelCostSchema),
  },
  { open: true },
);
export type ModelEntryConfigPayload = Static<typeof ModelEntryConfigSchema>;

const ModelOverrideConfigSchema = obj(
  {
    ...MODEL_COMMON_CONFIG_FIELDS,
    cost: opt(PartialModelCostSchema),
  },
  { open: true },
);
export type ModelOverrideConfigPayload = Static<typeof ModelOverrideConfigSchema>;

const ProviderConfigSchema = obj(
  {
    name: opt(str()),
    baseUrl: opt(str()),
    apiKey: opt(str()),
    api: opt(str()),
    oauth: opt(lit("radius")),
    headers: opt(map(str())),
    compat: opt(CompatConfigSchema),
    authHeader: opt(bool()),
    models: opt(arr(ModelEntryConfigSchema)),
    modelOverrides: opt(map(ModelOverrideConfigSchema)),
  },
  { open: true },
);
export type ProviderConfigPayload = Static<typeof ProviderConfigSchema>;

export const ModelsConfigInputSchema = obj(
  {
    providers: opt(map(ProviderConfigSchema)),
  },
  { open: true },
);
export type ModelsConfigInput = Static<typeof ModelsConfigInputSchema>;

export type ModelEntryConfig = {
  readonly id: string;
  readonly name?: string;
  readonly api?: string;
  readonly baseUrl?: string;
  readonly reasoning?: boolean;
  readonly thinkingLevelMap?: ThinkingLevelMapPayload;
  readonly input?: readonly ModelInputModalityPayload[];
  readonly inputLimits?: ModelInputLimitsPayload;
  readonly cost?: ModelCostPayload;
  readonly promptCache?: ModelPromptCachePayload;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly samplingParams?: SamplingParamsPayload;
  readonly samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevelPayload;
  readonly headers?: Readonly<Record<string, string>>;
  readonly compat?: CompatConfig;
};

export type ModelOverrideConfig = Omit<ModelEntryConfig, "id" | "api" | "baseUrl" | "cost"> & {
  readonly cost?: PartialModelCostPayload;
};

export type ProviderConfig = {
  readonly name?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly api?: string;
  readonly oauth?: "radius";
  readonly headers?: Readonly<Record<string, string>>;
  readonly compat?: CompatConfig;
  readonly authHeader?: boolean;
  readonly models?: readonly ModelEntryConfig[];
  readonly modelOverrides?: Readonly<Record<string, ModelOverrideConfig>>;
};

export type ModelsConfig = {
  readonly providers: Readonly<Record<string, ProviderConfig>>;
};

const ModelInfoSchema = obj({
  provider: str({ minLength: 1 }),
  id: str({ minLength: 1 }),
  name: str({ minLength: 1 }),
  api: str({ minLength: 1 }),
  reasoning: bool(),
  contextWindow: num({ minimum: 0 }),
  maxTokens: num({ minimum: 0 }),
  cost: ModelCostSchema,
  available: bool(),
  input: opt(InputModalitiesSchema),
  supportedThinkingLevels: opt(arr(ThinkingLevelSchema)),
  isCustom: opt(bool()),
  hasOverride: opt(bool()),
});
export type ModelInfo = Static<typeof ModelInfoSchema>;

export const ListModelsResponseSchema = obj({ models: arr(ModelInfoSchema) });
export type ListModelsResponse = Static<typeof ListModelsResponseSchema>;

export const RefreshModelsRequestSchema = obj({
  providers: opt(arr(str({ minLength: 1 }))),
  force: opt(bool()),
});
export type RefreshModelsRequest = Static<typeof RefreshModelsRequestSchema>;

export const RefreshModelsResponseSchema = obj({
  refreshed: lit(true),
  errors: map(ApiProblemSchema),
});
export type RefreshModelsResponse = Static<typeof RefreshModelsResponseSchema>;

export const ConnectionNoteSchema = obj({ text: str(), warning: opt(bool()) });
export type ConnectionNote = Static<typeof ConnectionNoteSchema>;

export const ModelDetailSchema = obj({
  provider: str({ minLength: 1 }),
  id: str({ minLength: 1 }),
  name: str({ minLength: 1 }),
  api: str({ minLength: 1 }),
  baseUrl: str(),
  reasoning: bool(),
  input: InputModalitiesSchema,
  contextWindow: num({ minimum: 0 }),
  maxTokens: num({ minimum: 0 }),
  cost: ModelCostSchema,
  available: bool(),
  isCustom: bool(),
  isBuiltin: bool(),
  hasOverride: bool(),
  supportedThinkingLevels: arr(ThinkingLevelSchema),
  thinkingLevels: ThinkingLevelConfigSchema,
  headers: opt(map(str())),
  compat: opt(obj({}, { open: true })),
  promptCache: opt(obj({}, { open: true })),
  inputLimits: opt(obj({}, { open: true })),
  samplingParams: opt(obj({}, { open: true })),
  samplingParamsByThinkingLevel: opt(obj({}, { open: true })),
  override: opt(obj({}, { open: true })),
});
export type ModelDetail = Static<typeof ModelDetailSchema>;

export const BuiltinModelMatchRequestSchema = obj({
  query: opt(str()),
  limit: opt(int({ minimum: 1, maximum: 50 })),
});
export type BuiltinModelMatchRequest = Static<typeof BuiltinModelMatchRequestSchema>;

const BuiltinFieldDiffSchema = obj({
  field: str(),
  applicable: bool(),
  checked: bool(),
  same: bool(),
  currentText: str(),
  referenceText: str(),
  value: unknown(),
});
export type BuiltinFieldDiff = Static<typeof BuiltinFieldDiffSchema>;

const BuiltinModelCandidateSchema = obj({
  providerId: str({ minLength: 1 }),
  modelId: str({ minLength: 1 }),
  name: str({ minLength: 1 }),
  api: str({ minLength: 1 }),
  reasoning: bool(),
  contextWindow: num({ minimum: 0 }),
  maxTokens: num({ minimum: 0 }),
  input: InputModalitiesSchema,
  tier: oneOf(["exact", "normalized", "fuzzy"]),
  diffs: arr(BuiltinFieldDiffSchema),
});
export type BuiltinModelCandidate = Static<typeof BuiltinModelCandidateSchema>;

export const BuiltinModelMatchResponseSchema = obj({
  candidates: arr(BuiltinModelCandidateSchema),
});
export type BuiltinModelMatchResponse = Static<typeof BuiltinModelMatchResponseSchema>;

export const SmokeTestModelRequestSchema = obj({
  thinkingLevel: opt(ThinkingLevelSchema),
  testTools: opt(bool()),
  timeoutMs: opt(int({ minimum: 1000, maximum: 60000 })),
});
export type SmokeTestModelRequest = Static<typeof SmokeTestModelRequestSchema>;

export const SmokeTestModelResponseSchema = obj({
  ok: bool(),
  ttftMs: opt(num()),
  totalMs: num(),
  sawReasoning: bool(),
  sawToolCall: bool(),
  usage: opt(
    obj({
      input: num({ minimum: 0 }),
      output: num({ minimum: 0 }),
      totalTokens: num({ minimum: 0 }),
    }),
  ),
  replyPreview: str(),
  error: opt(str()),
});
export type SmokeTestModelResponse = Static<typeof SmokeTestModelResponseSchema>;

export const ReloadModelsResponseSchema = obj({
  reloaded: lit(true),
  providerCount: int({ minimum: 0 }),
  modelCount: int({ minimum: 0 }),
  diagnostics: arr(ModelsConfigDiagnosticSchema),
});
export type ReloadModelsResponse = Static<typeof ReloadModelsResponseSchema>;

const ModelProfileSchema = obj({
  id: str({ minLength: 1 }),
  model: ModelChoiceSchema,
  description: str({ minLength: 1 }),
});
export type ModelProfile = Static<typeof ModelProfileSchema>;

export const ModelProfilesDocumentSchema = obj({
  profiles: arr(ModelProfileSchema),
  notes: opt(str()),
});
export type ModelProfilesDocument = Static<typeof ModelProfilesDocumentSchema>;

type ModelProfilePreset = {
  readonly id: string;
  readonly description: string;
};

export const DEFAULT_MODEL_PROFILE_PRESETS: readonly ModelProfilePreset[] = [
  {
    id: "Quick",
    description: "Fast, lightweight model for simple, well-scoped tasks.",
  },
  {
    id: "Balanced",
    description: "General-purpose model for everyday research, writing, and execution.",
  },
  {
    id: "Precise",
    description: "High-capability model for complex reasoning and high-stakes work.",
  },
] as const;
