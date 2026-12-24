import { DEFAULT_BACKGROUND_AFTER_MS } from "@eevee/agent";
import {
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  type ModelProfilesDocument,
  type ModelSlots,
  type SkillPolicyMap,
  type ToolsSettings,
} from "@eevee/protocol";

export type ProjectLimits = {
  readonly maxActiveWorkers: number;
  readonly backgroundAfterMs: number;
  readonly routerContextTokens: number;
  readonly workerContextTokens: number;
};

const PROJECT_LIMIT_KEYS = [
  "maxActiveWorkers",
  "backgroundAfterMs",
  "routerContextTokens",
  "workerContextTokens",
] as const satisfies readonly (keyof ProjectLimits)[];

export const DEFAULT_PROJECT_LIMITS: ProjectLimits = {
  maxActiveWorkers: 4,
  backgroundAfterMs: DEFAULT_BACKGROUND_AFTER_MS,
  routerContextTokens: DEFAULT_ROUTER_CONTEXT_TOKENS,
  workerContextTokens: DEFAULT_WORKER_CONTEXT_TOKENS,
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
  readonly workspaces: readonly [string, ...string[]];
  readonly env?: Readonly<Record<string, string>>;
  readonly sharedInstructions?: string;
  readonly routerInstructions?: string;
  readonly workerInstructions?: string;
  readonly genui?: boolean;
  readonly modelSlots?: ModelSlots;
  readonly modelProfiles?: ModelProfilesDocument;
  readonly toolPolicy?: ToolsSettings;
  readonly skillPolicy?: SkillPolicyMap;
  readonly limits: ProjectLimits;
};

export type ProjectConfigSource = {
  current(): ProjectConfig;
  subscribe(listener: () => void): () => void;
};

export function formatModelProfiles(doc: ModelProfilesDocument | undefined): string {
  const profiles = doc?.profiles ?? [];
  const notes = doc?.notes?.trim();
  const lines = profiles.length
    ? [
        "Worker model profiles (every Worker needs one: set `profile` on `worker start` or the Ticket):",
        ...profiles.map(({ id, description }) => `- ${id}: ${description}`),
      ]
    : [
        "No Worker profile has a model, so Workers can't be started. When work needs one, ask the user to choose a model for a Worker profile in Settings → Models.",
      ];
  if (notes) lines.push("", notes);
  return lines.join("\n");
}
