import { resolve } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { AgentChange, CompactionSettings, Registry } from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import type { McpToolSource } from "./mcp-source.ts";
import { defaultWorkerModel, type ResolvedProjectConfig } from "./project-config.ts";
import { resolveWorkerCompactionSettings } from "./role-config.ts";
import { buildWorkerAgent } from "./roles.ts";
import { resolveTicketModelChoice, type TicketModelChoice } from "./ticket-profile.ts";

export type AssertReadyFn = (
  target: "router" | "worker",
  options?: {
    readonly cwd?: string;
    readonly profile?: string;
    readonly model?: ModelChoice;
  },
) => void | Promise<void>;

export type WorkerModelSelection = {
  readonly profile?: string;
  readonly model?: ModelChoice;
};

export type WorkerLaunchPlan = {
  readonly cwd: string;
  readonly profileId?: string;
  readonly model?: ModelChoice;
  readonly agent: AgentChange;
};

export type WorkerModelSwitch = {
  readonly profileId?: string;
  readonly model: ModelChoice;
  readonly compaction: CompactionSettings | null | undefined;
};

export type TicketLauncherDeps = {
  readonly models: () => Models;
  readonly registry: Registry;
  readonly mcp?: McpToolSource;
  readonly config: () => ResolvedProjectConfig;
  readonly settingsCompaction?: CompactionSettings;
  readonly assertReady?: AssertReadyFn;
};

export class TicketLauncher {
  readonly #deps: TicketLauncherDeps;

  constructor(deps: TicketLauncherDeps) {
    this.#deps = deps;
  }

  defaultWorkerModel(): ModelChoice | undefined {
    return defaultWorkerModel(this.#deps.config());
  }

  workerCompaction(model: ModelChoice | undefined): CompactionSettings | null | undefined {
    const { limits } = this.#deps.config();
    return resolveWorkerCompactionSettings({
      models: this.#deps.models(),
      model,
      workerContextTokens: limits.workerContextTokens,
      workerKeepRecentRatio: limits.workerKeepRecentRatio,
      ...(this.#deps.settingsCompaction === undefined
        ? {}
        : { settingsCompaction: this.#deps.settingsCompaction }),
    });
  }

  async planStart(
    input: WorkerModelSelection & { readonly cwd?: string },
  ): Promise<WorkerLaunchPlan> {
    const config = this.#deps.config();
    const choice = this.#resolveChoice(input, defaultWorkerModel(config));
    const cwd = resolve(config.workspaces[0], input.cwd ?? ".");
    await this.#deps.assertReady?.("worker", {
      cwd,
      ...(choice.profileId === undefined ? {} : { profile: choice.profileId }),
      ...(choice.model === undefined ? {} : { model: choice.model }),
    });
    const compaction = this.workerCompaction(choice.model);
    return {
      cwd,
      ...(choice.profileId === undefined ? {} : { profileId: choice.profileId }),
      ...(choice.model === undefined ? {} : { model: choice.model }),
      agent: buildWorkerAgent({
        snapshot: this.#deps.registry.snapshot(),
        mcp: this.#deps.mcp,
        ...(choice.model === undefined ? {} : { model: choice.model }),
        ...(compaction == null ? {} : { compaction }),
        cwd,
        ...(config.toolPolicy === undefined ? {} : { toolPolicy: config.toolPolicy }),
      }),
    };
  }

  resolveSwitch(selection: WorkerModelSelection): WorkerModelSwitch | undefined {
    const choice = this.#resolveChoice(selection, undefined);
    if (!choice.hasChange || choice.model === undefined) return undefined;
    return {
      ...(choice.profileId === undefined ? {} : { profileId: choice.profileId }),
      model: choice.model,
      compaction: this.workerCompaction(choice.model),
    };
  }

  #resolveChoice(
    selection: WorkerModelSelection,
    defaultModel: ModelChoice | undefined,
  ): TicketModelChoice {
    return resolveTicketModelChoice({
      profiles: this.#deps.config().modelProfiles?.profiles ?? [],
      models: this.#deps.models(),
      ...(selection.profile === undefined ? {} : { profile: selection.profile }),
      ...(selection.model === undefined ? {} : { model: selection.model }),
      ...(defaultModel === undefined ? {} : { defaultModel }),
    });
  }
}
