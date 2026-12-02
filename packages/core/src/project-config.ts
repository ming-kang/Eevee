import { basename, resolve } from "node:path";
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

export const DEFAULT_PROJECT_LIMITS: ProjectLimits = {
  maxActiveWorkers: DEFAULT_MAX_ACTIVE_WORKERS,
  backgroundAfterMs: DEFAULT_BACKGROUND_AFTER_MS,
  routerContextTokens: DEFAULT_ROUTER_CONTEXT_TOKENS,
  routerMemoryViewRatio: DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  workerContextTokens: DEFAULT_WORKER_CONTEXT_TOKENS,
  workerKeepRecentRatio: DEFAULT_WORKER_KEEP_RECENT_RATIO,
};

export type ProjectConfig = {
  readonly title?: string;
  readonly workspaces: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly memory?: string;
  readonly routerInstructions?: string;
  readonly workerInstructions?: string;
  readonly modelSlots?: ModelSlots;
  readonly modelProfiles?: ModelProfilesDocument;
  readonly toolPolicy?: ToolPolicy;
  readonly skillPolicy?: SkillPolicyMap;
  readonly limits?: Partial<ProjectLimits>;
};

export type ResolvedProjectConfig = Omit<ProjectConfig, "title" | "workspaces" | "limits"> & {
  readonly title: string;
  readonly workspaces: readonly [string, ...string[]];
  readonly limits: ProjectLimits;
};

export type ProjectConfigSource = {
  current(): ProjectConfig;
  subscribe(listener: () => void): () => void;
};

export type ProjectConfigCell = ProjectConfigSource & {
  set(next: ProjectConfig): void;
  update(change: (current: ProjectConfig) => ProjectConfig): void;
};

export function createProjectConfigCell(initial: ProjectConfig): ProjectConfigCell {
  let current = initial;
  const listeners = new Set<() => void>();
  const set = (next: ProjectConfig): void => {
    current = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    current: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set,
    update: (change) => set(change(current)),
  };
}

export function resolveProjectConfig(config: ProjectConfig): ResolvedProjectConfig {
  const [first, ...rest] = config.workspaces;
  if (first === undefined) {
    throw new RangeError("Project config requires at least one workspace");
  }
  const primary = resolve(first);
  const { title, workspaces: _workspaces, limits, ...fields } = config;
  return {
    ...fields,
    title: title ?? (basename(primary) || primary),
    workspaces: [primary, ...rest.map((dir) => resolve(primary, dir))],
    limits: resolveLimits(limits),
  };
}

function resolveLimits(limits: Partial<ProjectLimits> | undefined): ProjectLimits {
  const defaults = DEFAULT_PROJECT_LIMITS;
  return {
    maxActiveWorkers: limits?.maxActiveWorkers ?? defaults.maxActiveWorkers,
    backgroundAfterMs: limits?.backgroundAfterMs ?? defaults.backgroundAfterMs,
    routerContextTokens: limits?.routerContextTokens ?? defaults.routerContextTokens,
    routerMemoryViewRatio: limits?.routerMemoryViewRatio ?? defaults.routerMemoryViewRatio,
    workerContextTokens: limits?.workerContextTokens ?? defaults.workerContextTokens,
    workerKeepRecentRatio: limits?.workerKeepRecentRatio ?? defaults.workerKeepRecentRatio,
  };
}

export function defaultWorkerModel(config: ResolvedProjectConfig): ModelChoice | undefined {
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
