import type { Models } from "@earendil-works/pi-ai";
import { errorMessage, readOutputFileSlice } from "@eevee/agent";
import type { ModelRuntime } from "@eevee/agent/models";
import type { ProjectHandle } from "@eevee/core";
import type {
  ProjectActivitySummary,
  ProjectDiagnostic,
  ProjectId,
  ProjectState,
  ReadinessReport,
  SystemDiagnosticsResponse,
} from "@eevee/protocol";
import type { DataDirLayout } from "./data-dir.ts";
import type { SettingsHandle } from "./engine-config.ts";
import {
  disposeEngineContext,
  type EngineContext,
  type EngineLifecycleState,
  type EngineOptions,
  openEngineContext,
} from "./engine-context.ts";
import type { EngineMcpAccessor } from "./engine-mcp.ts";
import type { ProjectsHandle } from "./engine-projects.ts";
import type { ProvidersHandle } from "./engine-providers-manage.ts";
import type { SkillsHandle } from "./engine-skills.ts";
import type { ProjectActivityEvent, ProjectFrame } from "./event-hub.ts";
import type { EngineMcpRuntime } from "./mcp-runtime.ts";
import { computeReadinessReport, type EngineRecoveryState } from "./readiness.ts";
import type { EngineStore } from "./store.ts";
import type { WorkspaceFileIndex } from "./workspace-files.ts";

export type { ScopedMcpHandle } from "./engine-mcp.ts";
export type { ListEntriesParams } from "./engine-projects.ts";
export type { ProjectActivityEvent, ProjectFrame } from "./event-hub.ts";
export type { OpenProjectStorage } from "./project-pool.ts";
export type { LoginSseFrame } from "./provider-login.ts";

function summarizeDiagnosticCounts(state: ProjectState): {
  readonly runningTickets: number;
  readonly totalTickets: number;
  readonly pendingQuestions: number;
} {
  const { runningTickets, totalTickets, pendingQuestions } = state.counts;
  return { runningTickets, totalTickets, pendingQuestions };
}

export class Engine {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly modelRuntime: ModelRuntime;
  readonly mcpRuntime: EngineMcpRuntime;
  readonly providers: ProvidersHandle;
  readonly settings: SettingsHandle;
  readonly skills: SkillsHandle;
  readonly mcp: EngineMcpAccessor;
  readonly projects: ProjectsHandle;
  readonly workspaceIndex: WorkspaceFileIndex;

  readonly #ctx: EngineContext;
  readonly #state: EngineLifecycleState;
  readonly #startedAt: number;
  #recovery: EngineRecoveryState = { status: "ready" };
  #closePromise: Promise<void> | undefined;

  private constructor(ctx: EngineContext, state: EngineLifecycleState) {
    this.#ctx = ctx;
    this.#state = state;
    this.#startedAt = Date.now();
    this.layout = ctx.layout;
    this.store = ctx.store;
    this.modelRuntime = ctx.modelRuntime;
    this.mcpRuntime = ctx.mcpRuntime;
    this.providers = ctx.providers;
    this.settings = ctx.settings;
    this.skills = ctx.skills;
    this.mcp = ctx.mcp;
    this.projects = ctx.projects;
    this.workspaceIndex = ctx.workspaceIndex;
  }

  static async open(options: EngineOptions = {}): Promise<Engine> {
    const state: EngineLifecycleState = { closed: false };
    const ctx = await openEngineContext(options, state);
    return new Engine(ctx, state);
  }

  models(): Models {
    return this.#ctx.models();
  }

  async acquireProject(projectId: ProjectId) {
    this.#ctx.assertOpen();
    return this.#ctx.pool.acquireProject(projectId);
  }

  async openProject(projectId: ProjectId): Promise<ProjectHandle> {
    this.#ctx.assertOpen();
    return this.#ctx.pool.openProject(projectId);
  }

  isProjectOpen(projectId: ProjectId): boolean {
    return this.#ctx.pool.isProjectOpen(projectId);
  }

  subscribeActivity(listener: (event: ProjectActivityEvent) => void): () => void {
    this.#ctx.assertOpen();
    return this.#ctx.pool.subscribeActivity(listener);
  }

  subscribeProjectFrames(
    projectId: ProjectId,
    listener: (frame: ProjectFrame) => void,
  ): () => void {
    this.#ctx.assertOpen();
    return this.#ctx.pool.subscribeProjectFrames(projectId, listener);
  }

  snapshotAllSummaries(): Record<string, ProjectActivitySummary> {
    this.#ctx.assertOpen();
    return this.#ctx.pool.snapshotAllSummaries();
  }

  async recoverProjects(): Promise<void> {
    this.#ctx.assertOpen();
    this.#recovery = { status: "pending" };
    try {
      await this.#ctx.pool.recoverProjects();
      this.#recovery = { status: "ready" };
    } catch (error) {
      this.#recovery = {
        status: "failed",
        message: errorMessage(error),
      };
      throw error;
    }
  }

  async ready(): Promise<ReadinessReport> {
    this.#ctx.assertOpen();
    return computeReadinessReport({
      recovery: this.#recovery,
      models: this.#ctx.models,
      knobs: this.#ctx.knobs,
      store: this.store,
    });
  }

  async diagnostics(): Promise<SystemDiagnosticsResponse> {
    this.#ctx.assertOpen();
    const projects = this.store.listProjects();
    const projectStats: ProjectDiagnostic[] = await Promise.all(
      projects.map(async (project) => {
        const handle = this.#ctx.pool.getOpenHandle(project.id);
        const state = await handle?.snapshot().catch(() => undefined);
        return {
          id: project.id,
          title: project.title,
          state: handle === undefined ? "not_open" : "active",
          ...(handle && { configStatus: handle.configStatus }),
          ...(state === undefined ? {} : summarizeDiagnosticCounts(state)),
        };
      }),
    );
    let recentLogs: string[] = [];
    try {
      const slice = await readOutputFileSlice(this.layout.daemonLogFile, {
        mode: "tail",
        bytes: 32_768,
      });
      recentLogs = slice.text
        .split(/\r?\n/)
        .filter((line) => line.length > 0)
        .slice(-40);
    } catch {
      recentLogs = [];
    }
    return {
      uptimeMs: Math.max(0, Date.now() - this.#startedAt),
      dataDir: this.layout.root,
      projects: projectStats,
      recentLogs,
    };
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#dispose();
    return this.#closePromise;
  }

  async #dispose(): Promise<void> {
    this.#state.closed = true;
    await disposeEngineContext(this.#ctx);
  }
}
