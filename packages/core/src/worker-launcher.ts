import { resolve } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { AgentChange, CompactionSettings, Registry } from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import type { AgentRole, WorkerProfile } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import type { McpToolSource } from "./mcp-source.ts";
import type { ProjectConfig } from "./project-config.ts";
import { roleCompaction } from "./role-config.ts";
import { buildRoleAgent, roleTools } from "./roles.ts";
import { resolveWorkerProfile } from "./worker-profile.ts";

export type AssertReadyFn = (
  target: AgentRole,
  options?: {
    readonly cwd?: string;
    readonly profile?: WorkerProfile;
    readonly model?: ModelChoice;
  },
) => void | Promise<void>;

export type WorkerLaunchPlan = {
  readonly cwd: string;
  readonly profileId: WorkerProfile;
  readonly model: ModelChoice;
  readonly agent: AgentChange;
};

type WorkerLauncherDeps = {
  readonly models: () => Models;
  readonly registry: Registry;
  readonly mcp?: McpToolSource;
  readonly config: () => ProjectConfig;
  readonly settingsCompaction?: CompactionSettings;
  readonly assertReady?: AssertReadyFn;
};

export class WorkerLauncher {
  readonly #deps: WorkerLauncherDeps;

  constructor(deps: WorkerLauncherDeps) {
    this.#deps = deps;
  }

  async planStart(input: { readonly profile?: WorkerProfile }): Promise<WorkerLaunchPlan> {
    const config = this.#deps.config();
    const { id: profileId, model } = resolveWorkerProfile(
      config.modelSlots?.workers,
      input.profile,
    );
    const models = this.#deps.models();
    if (!models.getModel(model.provider, model.modelId)) {
      throw new ProjectError(
        "invalid_request",
        `Worker profile "${profileId}" references unknown model ${model.provider}/${model.modelId}.`,
      );
    }
    const cwd = resolve(config.workspaces[0]);
    await this.#deps.assertReady?.("worker", { cwd, profile: profileId, model });
    const compaction = roleCompaction(
      "worker",
      {
        config,
        models,
        settingsCompaction: this.#deps.settingsCompaction,
      },
      model,
    );
    const tools = roleTools("worker", {
      snapshot: this.#deps.registry.snapshot(),
      mcp: this.#deps.mcp,
      toolPolicy: config.toolPolicy,
    });
    return {
      cwd,
      profileId,
      model,
      agent: buildRoleAgent(tools, {
        model,
        ...(compaction == null ? {} : { compaction }),
        cwd,
      }),
    };
  }
}
