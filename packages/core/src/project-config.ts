import { DEFAULT_BACKGROUND_AFTER_MS, type ModelChoice } from "@eevee/agent";
import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  type ModelProfilesDocument,
  type SkillPolicyMap,
} from "@eevee/protocol";
import type { ModelSlots, ToolPolicy } from "./roles.ts";

export const DEFAULT_MAX_ACTIVE_WORKERS = 3;

export type ProjectLimits = {
  readonly maxActiveWorkers: number;
  readonly backgroundAfterMs: number;
  readonly routerContextTokens: number;
  readonly routerMemoryViewRatio: number;
  readonly workerContextTokens: number;
  readonly workerKeepRecentRatio: number;
};

export const PROJECT_LIMIT_KEYS = [
  "maxActiveWorkers",
  "backgroundAfterMs",
  "routerContextTokens",
  "routerMemoryViewRatio",
  "workerContextTokens",
  "workerKeepRecentRatio",
] as const satisfies readonly (keyof ProjectLimits)[];

export const DEFAULT_PROJECT_LIMITS: ProjectLimits = {
  maxActiveWorkers: DEFAULT_MAX_ACTIVE_WORKERS,
  backgroundAfterMs: DEFAULT_BACKGROUND_AFTER_MS,
  routerContextTokens: DEFAULT_ROUTER_CONTEXT_TOKENS,
  routerMemoryViewRatio: DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  workerContextTokens: DEFAULT_WORKER_CONTEXT_TOKENS,
  workerKeepRecentRatio: DEFAULT_WORKER_KEEP_RECENT_RATIO,
};

export type ProjectLimitsLayer = {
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
  readonly workspaces: readonly [string, ...string[]];
  readonly env?: Readonly<Record<string, string>>;
  readonly memory?: string;
  readonly routerInstructions?: string;
  readonly workerInstructions?: string;
  readonly modelSlots?: ModelSlots;
  readonly modelProfiles?: ModelProfilesDocument;
  readonly toolPolicy?: ToolPolicy;
  readonly skillPolicy?: SkillPolicyMap;
  readonly limits: ProjectLimits;
};

export type ProjectConfigSource = {
  current(): ProjectConfig;
  subscribe(listener: () => void): () => void;
};

export function defaultWorkerModel(config: ProjectConfig): ModelChoice | undefined {
  return config.modelSlots?.worker ?? config.modelSlots?.router;
}

export function formatModelProfiles(doc: ModelProfilesDocument | undefined): string | undefined {
  if (doc === undefined) return undefined;
  const notes = doc.notes?.trim();
  if (doc.profiles.length === 0 && !notes) return undefined;
  const lines: string[] = [];
  if (doc.profiles.length > 0) {
    lines.push(
      "Configured Worker model profiles (pass `profile` name to `ticket` `start` or `send`):",
    );
    for (const profile of doc.profiles) {
      lines.push(`- ${profile.id}: ${profile.description}`);
    }
  }
  if (notes) {
    if (lines.length > 0) lines.push("");
    lines.push(notes);
  }
  return lines.join("\n");
}
