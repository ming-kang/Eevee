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
import { MAX_CONTEXT_RATIO, MIN_CONTEXT_RATIO } from "../context-budget.ts";
import { ModelSlotsOverrideSchema, ModelSlotsPatchSchema, ToolsSettingsSchema } from "./common.ts";
import { McpServerConfigSchema } from "./mcp.ts";
import { ModelsConfigInputSchema } from "./models.ts";
import { ModelProfilesDocumentSchema } from "./providers.ts";
import { SkillPolicyMapSchema } from "./skills.ts";

const CONTEXT_RATIO_SCHEMA = num({ minimum: MIN_CONTEXT_RATIO, maximum: MAX_CONTEXT_RATIO });

export const NetworkProxySchema = obj({
  url: str({ minLength: 1 }),
  noProxy: opt(str()),
});
export type NetworkProxy = Static<typeof NetworkProxySchema>;

export const EngineSettingsSchema = obj({
  maxActiveWorkers: opt(int({ minimum: 1 })),
  backgroundAfterMs: opt(int({ minimum: 0 })),
  routerContextTokens: opt(int({ minimum: 1 })),
  routerMemoryViewRatio: opt(CONTEXT_RATIO_SCHEMA),
  workerContextTokens: opt(int({ minimum: 1 })),
  workerKeepRecentRatio: opt(CONTEXT_RATIO_SCHEMA),
  models: opt(ModelSlotsOverrideSchema),
  tools: opt(ToolsSettingsSchema),
  routerInstructions: opt(str()),
  proxy: opt(NetworkProxySchema),
});
export type EngineSettings = Static<typeof EngineSettingsSchema>;

export const EngineSettingsPatchSchema = obj({
  maxActiveWorkers: opt(int({ minimum: 1 })),
  backgroundAfterMs: opt(int({ minimum: 0 })),
  routerContextTokens: opt(nullable(int({ minimum: 1 }))),
  routerMemoryViewRatio: opt(nullable(CONTEXT_RATIO_SCHEMA)),
  workerContextTokens: opt(nullable(int({ minimum: 1 }))),
  workerKeepRecentRatio: opt(nullable(CONTEXT_RATIO_SCHEMA)),
  models: opt(nullable(ModelSlotsPatchSchema)),
  tools: opt(nullable(ToolsSettingsSchema)),
  merge: opt(bool()),
  routerInstructions: opt(nullable(str())),
  proxy: opt(nullable(NetworkProxySchema)),
});
export type EngineSettingsPatch = Static<typeof EngineSettingsPatchSchema>;

export const ConfigBundleSchema = obj({
  version: lit(1),
  settings: EngineSettingsSchema,
  modelProfiles: ModelProfilesDocumentSchema,
  mcpServers: map(McpServerConfigSchema),
  skillsPolicy: opt(SkillPolicyMapSchema),
  modelsConfig: opt(ModelsConfigInputSchema),
});
export type ConfigBundle = Static<typeof ConfigBundleSchema>;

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

export const ProjectDreamerStateSchema = oneOf([
  "running",
  "idle",
  "disabled",
  "failing",
  "not_open",
]);
export type ProjectDreamerState = Static<typeof ProjectDreamerStateSchema>;

export const ProjectDreamerDiagnosticSchema = obj({
  active: bool(),
  running: bool(),
  state: ProjectDreamerStateSchema,
  reason: str({ minLength: 1 }),
  modelKey: opt(str()),
  inFlight: opt(int({ minimum: 0 })),
  queued: opt(int({ minimum: 0 })),
  retrying: opt(int({ minimum: 0 })),
  lastError: opt(str()),
});
export type ProjectDreamerDiagnostic = Static<typeof ProjectDreamerDiagnosticSchema>;

export const ProjectDiagnosticSchema = obj({
  id: str({ minLength: 1 }),
  title: str({ minLength: 1 }),
  state: oneOf(["active", "not_open"]),
  runningTickets: opt(int({ minimum: 0 })),
  totalTickets: opt(int({ minimum: 0 })),
  pendingInbox: opt(int({ minimum: 0 })),
  dreamerRunning: bool(),
  dreamer: opt(ProjectDreamerDiagnosticSchema),
});
export type ProjectDiagnostic = Static<typeof ProjectDiagnosticSchema>;

export const SystemDiagnosticsResponseSchema = obj({
  uptimeMs: num({ minimum: 0 }),
  dataDir: str(),
  projects: arr(ProjectDiagnosticSchema),
  recentLogs: arr(str()),
});
export type SystemDiagnosticsResponse = Static<typeof SystemDiagnosticsResponseSchema>;
