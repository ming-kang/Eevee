import { DEFAULT_BACKGROUND_AFTER_MS, type TasksExtensionOptions } from "@eevee/agent";
import {
  configuredWorkerProfiles,
  type ModelSlots,
  type SkillPolicyMap,
  type ToolsSettings,
  WORKER_PROFILE_DESCRIPTIONS,
  type WorkerModels,
  type Workspace,
} from "@eevee/protocol";

export type ProjectLimits = {
  readonly maxActiveWorkers: number;
  readonly backgroundAfterMs: number;
};

const PROJECT_LIMIT_KEYS = [
  "maxActiveWorkers",
  "backgroundAfterMs",
] as const satisfies readonly (keyof ProjectLimits)[];

export const DEFAULT_PROJECT_LIMITS: ProjectLimits = {
  maxActiveWorkers: 4,
  backgroundAfterMs: DEFAULT_BACKGROUND_AFTER_MS,
};

type ProjectLimitsLayer = {
  readonly [Key in keyof ProjectLimits]?: number | undefined;
};

export function resolveProjectLimits(...layers: readonly ProjectLimitsLayer[]): ProjectLimits {
  const limits: Record<keyof ProjectLimits, number> = { ...DEFAULT_PROJECT_LIMITS };
  for (const layer of layers) {
    for (const key of PROJECT_LIMIT_KEYS) {
      const value = layer[key];
      if (value !== undefined) limits[key] = value;
    }
  }
  return limits;
}

export type ProjectConfig = {
  readonly title: string;
  readonly workDir: string;
  readonly workspaces: readonly Workspace[];
  readonly shellEnvironment?: TasksExtensionOptions["shellEnvironment"];
  readonly sharedInstructions?: string;
  readonly genui?: boolean;
  readonly modelSlots?: ModelSlots;
  readonly toolPolicy?: ToolsSettings;
  readonly skillPolicy?: SkillPolicyMap;
  readonly limits: ProjectLimits;
};

export type ProjectConfigSource = {
  current(): ProjectConfig;
  subscribe(listener: () => void): () => void;
};

export function formatWorkerProfiles(workers: WorkerModels | undefined): string {
  const profiles = configuredWorkerProfiles(workers);
  if (!profiles.length)
    return "No Worker profile has a model. Workers cannot start until one is set in Settings → Models.";
  return [
    "Available Worker profiles (set `profile` on every `worker start`, even when only one is available):",
    ...profiles.map(({ id }) => `- ${id}: ${WORKER_PROFILE_DESCRIPTIONS[id]}`),
  ].join("\n");
}
