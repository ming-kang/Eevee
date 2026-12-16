export { AuthStorage } from "./auth-storage.ts";
export {
  type BuiltinFieldDiff,
  type BuiltinModelMatch,
  type BuiltinProviderInfo,
  baseUrlPlaceholder,
  type CompatFieldInfo,
  compatFieldsForApi,
  computeBuiltinFieldDiffs,
  describeConnectionUrl,
  getBuiltinProviderIds,
  getBuiltinProviderInfo,
  isBuiltinProviderId,
  matchBuiltinModels,
  SUPPORTED_CHAT_APIS,
  validateBaseUrl,
} from "./catalog.ts";
export {
  type LenientModelsConfigParseResult,
  type ModelEntryConfig,
  type ModelOverrideConfig,
  type ModelsConfig,
  ModelsConfigError,
  type ProviderConfig,
  parseModelsConfig,
  parseModelsConfigLenient,
} from "./model-config.ts";
export {
  type ModelSpecResolution,
  type ResolvedModelSpec,
  resolveModelSpec,
} from "./model-resolver.ts";
export {
  deleteCustomModel,
  deleteModelOverride,
  deleteProviderConfig,
  importCustomModels,
  type ModelEntryPatch,
  type ModelOverridePatch,
  type ModelsJsonDocument,
  type ModelsMutation,
  type Mutable,
  type MutableModelsConfig,
  mutateModelsJson,
  type ProviderConfigPatch,
  patchCustomModel,
  readModelsJsonDocument,
  upsertCustomModel,
  upsertModelOverride,
  upsertProviderConfig,
  writeModelsJsonFile,
} from "./models-json-store.ts";
export { FileModelsStore } from "./models-store.ts";
export {
  modelCatalogUrl,
  type ProbedModel,
  type ProbeProviderModelsOptions,
  type ProviderProbeResult,
  probeProviderModels,
} from "./probe.ts";
export {
  type ComposeEnvironment,
  resolveProviderAuthHeaders,
  withConfigHeaders,
} from "./provider-auth.ts";
export {
  type ComposeOptions,
  composeProviders,
  type PreparedModelsConfig,
  prepareModelsConfig,
} from "./provider-composer.ts";
export {
  AUTH_FILE,
  MODELS_FILE,
  MODELS_STORE_FILE,
  type ModelChoice,
  ModelRuntime,
  type ModelRuntimeOptions,
  type ModelsConfigDiagnostic,
  type ProviderAuthSummary,
  type ResolvedModelChoice,
} from "./runtime.ts";
export {
  type ModelSmokeTestOptions,
  type ModelSmokeTestResult,
  runModelSmokeTest,
} from "./smoke-test.ts";
export {
  ALL_THINKING_LEVELS,
  DEFAULT_ENABLED_LEVELS,
  decodeThinkingLevelConfig,
  type EncodeThinkingLevelOptions,
  encodeThinkingLevelConfig,
  normalizeThinkingLevelMapForRuntime,
  OPENAI_RESPONSES_APIS,
  type ThinkingLevelConfig,
  type ThinkingLevelRule,
} from "./thinking-map.ts";
