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
import { ModelProfilesDocumentSchema } from "./providers.ts";
import { SkillPolicyMapSchema } from "./skills.ts";

export const PromptTemplateSchema = obj({
  name: str({ minLength: 1 }),
  content: str({ minLength: 1 }),
});
export type PromptTemplate = Static<typeof PromptTemplateSchema>;

const CONTEXT_RATIO_SCHEMA = num({ minimum: MIN_CONTEXT_RATIO, maximum: MAX_CONTEXT_RATIO });

export const EngineSettingsSchema = obj({
  maxActiveWorkers: opt(int({ minimum: 0 })),
  backgroundAfterMs: opt(int({ minimum: 0 })),
  routerContextTokens: opt(int({ minimum: 1 })),
  routerMemoryViewRatio: opt(CONTEXT_RATIO_SCHEMA),
  workerContextTokens: opt(int({ minimum: 1 })),
  workerKeepRecentRatio: opt(CONTEXT_RATIO_SCHEMA),
  idleHibernateMs: opt(int({ minimum: 0 })),
  models: opt(ModelSlotsOverrideSchema),
  tools: opt(ToolsSettingsSchema),
  routerInstructions: opt(str()),
  promptTemplates: opt(arr(PromptTemplateSchema)),
});
export type EngineSettings = Static<typeof EngineSettingsSchema>;

export const EngineSettingsPatchSchema = obj({
  maxActiveWorkers: opt(int({ minimum: 0 })),
  backgroundAfterMs: opt(int({ minimum: 0 })),
  routerContextTokens: opt(int({ minimum: 1 })),
  routerMemoryViewRatio: opt(CONTEXT_RATIO_SCHEMA),
  workerContextTokens: opt(int({ minimum: 1 })),
  workerKeepRecentRatio: opt(CONTEXT_RATIO_SCHEMA),
  idleHibernateMs: opt(int({ minimum: 0 })),
  models: opt(nullable(ModelSlotsPatchSchema)),
  tools: opt(nullable(ToolsSettingsSchema)),
  merge: opt(bool()),
  routerInstructions: opt(nullable(str())),
  promptTemplates: opt(nullable(arr(PromptTemplateSchema))),
});
export type EngineSettingsPatch = Static<typeof EngineSettingsPatchSchema>;

export const ConfigBundleSchema = obj({
  version: lit(1),
  settings: EngineSettingsSchema,
  modelProfiles: ModelProfilesDocumentSchema,
  mcpServers: map(McpServerConfigSchema),
  skillsPolicy: opt(SkillPolicyMapSchema),
  modelsConfig: opt(obj({}, { open: true })),
});
export type ConfigBundle = Static<typeof ConfigBundleSchema>;

export const WebSessionResponseSchema = obj({ authenticated: bool() });
export type WebSessionResponse = Static<typeof WebSessionResponseSchema>;

export const CreateWebSessionRequestSchema = obj({
  token: opt(str({ minLength: 1 })),
  ticket: opt(str({ minLength: 1 })),
});
export type CreateWebSessionRequest = Static<typeof CreateWebSessionRequestSchema>;

export const CreateWebTicketResponseSchema = obj({
  ticket: str({ minLength: 1 }),
  expiresAt: num(),
});
export type CreateWebTicketResponse = Static<typeof CreateWebTicketResponseSchema>;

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
});
export type DirectoryEntry = Static<typeof DirectoryEntrySchema>;

export const ListDirectoriesResponseSchema = obj({
  resolvedDir: str(),
  parentDir: nullable(str()),
  exactDirectory: nullable(str()),
  entries: arr(DirectoryEntrySchema),
  roots: arr(DirectoryEntrySchema),
});
export type ListDirectoriesResponse = Static<typeof ListDirectoriesResponseSchema>;

export const ProjectDiagnosticSchema = obj({
  id: str({ minLength: 1 }),
  title: str({ minLength: 1 }),
  state: oneOf(["active", "hibernated"]),
  activeWorkers: opt(int({ minimum: 0 })),
  totalWorkers: opt(int({ minimum: 0 })),
  dreamerRunning: bool(),
});
export type ProjectDiagnostic = Static<typeof ProjectDiagnosticSchema>;

export const SystemDiagnosticsResponseSchema = obj({
  uptimeMs: num({ minimum: 0 }),
  dataDir: str(),
  projects: arr(ProjectDiagnosticSchema),
  recentLogs: arr(str()),
});
export type SystemDiagnosticsResponse = Static<typeof SystemDiagnosticsResponseSchema>;
