import { resolve } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { AgentChange, CompactionSettings, Registry } from "@earendil-works/pi-durable";
import type { ModelChoice } from "@eevee/agent";
import type { AgentRole } from "@eevee/protocol";
import type { McpToolSource } from "./mcp-source.ts";
import type { ProjectConfig } from "./project-config.ts";
import { workerCompaction } from "./role-config.ts";
import { buildRoleAgent, roleTools } from "./roles.ts";
import { resolveWorkerProfile } from "./worker-profile.ts";

export type AssertReadyFn = (
  target: AgentRole,
  options?: {
    readonly cwd?: string;
    readonly profile?: string;
    readonly model?: ModelChoice;
  },
) => void | Promise<void>;

export type WorkerLaunchPlan = {
  readonly cwd: string;
  readonly profileId: string;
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

  async planStart(input: {
    readonly profile?: string;
    readonly cwd?: string;
  }): Promise<WorkerLaunchPlan> {
    const config = this.#deps.config();
    const { id: profileId, model } = resolveWorkerProfile(
      config.modelProfiles?.profiles ?? [],
      input.profile,
      this.#deps.models(),
    );
    const cwd = resolve(config.workspaces[0], input.cwd ?? ".");
    await this.#deps.assertReady?.("worker", { cwd, profile: profileId, model });
    const compaction = workerCompaction(
      {
        config,
        models: this.#deps.models(),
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
