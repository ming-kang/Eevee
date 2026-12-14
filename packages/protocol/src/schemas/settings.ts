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
} from "@earendil-works/pi-schema";
import {
  ModelSlotsOverrideSchema,
  ModelSlotsPatchSchema,
  parseWithSchema,
  ToolsSettingsSchema,
} from "./common.ts";
import { McpServerConfigSchema } from "./mcp.ts";
import { ModelsConfigInputSchema } from "./models.ts";
import { ModelProfilesDocumentSchema } from "./providers.ts";
import { SkillPolicyMapSchema } from "./skills.ts";

export const NetworkProxySchema = obj({
  url: str({ minLength: 1 }),
  noProxy: opt(str()),
});
export type NetworkProxy = Static<typeof NetworkProxySchema>;

const settingsFields = {
  maxActiveWorkers: opt(int({ minimum: 1 })),
  backgroundAfterMs: opt(int({ minimum: 0 })),
  routerContextTokens: opt(int({ minimum: 1 })),
  workerContextTokens: opt(int({ minimum: 1 })),
  models: opt(ModelSlotsOverrideSchema),
  tools: opt(ToolsSettingsSchema),
  routerInstructions: opt(str()),
  proxy: opt(NetworkProxySchema),
};
export const EngineSettingsSchema = obj(settingsFields);
export const StoredEngineSettingsSchema = obj({
  ...settingsFields,
  workerKeepRecentRatio: opt(num()),
});
export type EngineSettings = Static<typeof EngineSettingsSchema>;

export const EngineSettingsPatchSchema = obj({
  maxActiveWorkers: opt(int({ minimum: 1 })),
  backgroundAfterMs: opt(int({ minimum: 0 })),
  routerContextTokens: opt(nullable(int({ minimum: 1 }))),
  workerContextTokens: opt(nullable(int({ minimum: 1 }))),
  models: opt(nullable(ModelSlotsPatchSchema)),
  tools: opt(nullable(ToolsSettingsSchema)),
  merge: opt(bool()),
  routerInstructions: opt(nullable(str())),
  proxy: opt(nullable(NetworkProxySchema)),
});
export type EngineSettingsPatch = Static<typeof EngineSettingsPatchSchema>;

const bundleFields = {
  version: lit(1),
  modelProfiles: ModelProfilesDocumentSchema,
  mcpServers: map(McpServerConfigSchema),
  skillsPolicy: opt(SkillPolicyMapSchema),
  modelsConfig: opt(ModelsConfigInputSchema),
};
export const ConfigBundleSchema = obj({ ...bundleFields, settings: EngineSettingsSchema });
const BackupSchema = obj({ ...bundleFields, settings: StoredEngineSettingsSchema });
export type ConfigBundle = Static<typeof ConfigBundleSchema>;

export function parseConfigBackup(value: unknown): ConfigBundle {
  const bundle = parseWithSchema(BackupSchema, value, "ConfigBundle");
  const { workerKeepRecentRatio: _retired, ...settings } = bundle.settings;
  return { ...bundle, settings };
}

export const PickDirectoryRequestSchema = obj({
  initialPath: opt(str({ minLength: 1 })),
  title: opt(str({ minLength: 1 })),
});
export type PickDirectoryRequest = Static<typeof PickDirectoryRequestSchema>;

export const PickDirectoryResponseSchema = obj({
  path: nullable(str({ minLength: 1 })),
  cancelled: bool(),
});
export type PickDirectoryResponse = Static<typeof PickDirectoryResponseSchema>;

export const DirectoryEntrySchema = obj({
  name: str({ minLength: 1 }),
  path: str({ minLength: 1 }),
  git: opt(bool()),
});
export type DirectoryEntry = Static<typeof DirectoryEntrySchema>;

export const ListDirectoriesResponseSchema = obj({
  resolvedDir: str(),
  parentDir: nullable(str()),
  exactDirectory: nullable(str()),
  entries: arr(DirectoryEntrySchema),
  roots: arr(DirectoryEntrySchema),
  drives: opt(arr(DirectoryEntrySchema)),
  recent: opt(arr(DirectoryEntrySchema)),
});
export type ListDirectoriesResponse = Static<typeof ListDirectoriesResponseSchema>;

export const CreateDirectoryRequestSchema = obj({
  parent: str({ minLength: 1 }),
  name: str({ minLength: 1, maxLength: 255 }),
});
export type CreateDirectoryRequest = Static<typeof CreateDirectoryRequestSchema>;

export const ProjectDiagnosticSchema = obj({
  id: str({ minLength: 1 }),
  title: str({ minLength: 1 }),
  state: oneOf(["active", "not_open"]),
  runningTickets: opt(int({ minimum: 0 })),
  totalTickets: opt(int({ minimum: 0 })),
  pendingInbox: opt(int({ minimum: 0 })),
});
export type ProjectDiagnostic = Static<typeof ProjectDiagnosticSchema>;

export const SystemDiagnosticsResponseSchema = obj({
  uptimeMs: num({ minimum: 0 }),
  dataDir: str(),
  projects: arr(ProjectDiagnosticSchema),
  recentLogs: arr(str()),
});
export type SystemDiagnosticsResponse = Static<typeof SystemDiagnosticsResponseSchema>;
