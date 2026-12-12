import type { Models } from "@earendil-works/pi-ai";
import { readOutputFileSlice } from "@eevee/agent";
import type { ModelRuntime } from "@eevee/agent/models";
import type { ProjectHandle } from "@eevee/core";
import type {
  EeveeEvent,
  MemoryPulse,
  ProjectActivitySummary,
  ProjectDiagnostic,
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
import { describeProjectDreamer } from "./engine-memory.ts";
import type { ProjectsHandle } from "./engine-projects.ts";
import type { ProvidersHandle } from "./engine-providers-manage.ts";
import type { SkillsHandle } from "./engine-skills.ts";
import type { PoolStateEvent, ProjectFrame } from "./event-hub.ts";
import type { EngineMcpRuntime } from "./mcp-runtime.ts";
import { computeReadinessReport, type EngineRecoveryState } from "./readiness.ts";
import type { EngineStore } from "./store.ts";
import type { WorkspaceFileIndex } from "./workspace-files.ts";

export type {
  ExportConfigOptions,
  SettingsHandle,
} from "./engine-config.ts";
export type { EngineOptions } from "./engine-context.ts";
export { EngineError, type EngineErrorOptions, StoreValidationError } from "./engine-error.ts";
export type {
  EngineMcpAccessor,
  GlobalMcpHandle,
  ProjectMcpHandle,
  ScopedMcpHandle,
} from "./engine-mcp.ts";
export type { ListEntriesParams, ProjectsHandle } from "./engine-projects.ts";
export type { ProvidersHandle } from "./engine-providers-manage.ts";
export type { SkillsHandle } from "./engine-skills.ts";
export {
  type OwnedTaskStream,
  type OwnedTaskStreamCallbacks,
  type TaskOwner,
  taskStatusPhase,
} from "./engine-task-stream.ts";
export type { PoolStateEvent, ProjectFrame } from "./event-hub.ts";
export type { OpenProjectStorage } from "./project-pool.ts";
export type { LoginSseFrame } from "./provider-login.ts";

function summarizeDiagnosticCounts(state: ProjectState): {
  readonly runningTickets: number;
  readonly totalTickets: number;
  readonly pendingInbox: number;
} {
  return {
    runningTickets: state.tickets.filter(
      (ticket) => ticket.status === "running" || ticket.status === "stopping",
    ).length,
    totalTickets: state.tickets.length,
    pendingInbox: state.inbox.filter((item) => item.status === "pending").length,
  };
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

  async openProject(projectId: string): Promise<ProjectHandle> {
    this.#ctx.assertOpen();
    return this.#ctx.pool.openProject(projectId);
  }

  isProjectOpen(projectId: string): boolean {
    return this.#ctx.pool.isProjectOpen(projectId);
  }

  subscribeStateEvents(listener: (event: PoolStateEvent) => void): () => void {
    this.#ctx.assertOpen();
    return this.#ctx.pool.subscribeStateEvents(listener);
  }

  subscribeProjectFrames(projectId: string, listener: (frame: ProjectFrame) => void): () => void {
    this.#ctx.assertOpen();
    return this.#ctx.pool.subscribeProjectFrames(projectId, listener);
  }

  cachedProjectState(projectId: string): ProjectState | undefined {
    return this.#ctx.pool.getCachedState(projectId);
  }

  replayProjectEvents(projectId: string, after: number): EeveeEvent[] | undefined {
    return this.#ctx.pool.replayEvents(projectId, after);
  }

  projectMemoryPulse(projectId: string): MemoryPulse | undefined {
    return this.#ctx.pool.memoryPulse(projectId);
  }

  async snapshotAllSummaries(
    shouldStop?: () => boolean,
  ): Promise<Record<string, ProjectActivitySummary>> {
    this.#ctx.assertOpen();
    return this.#ctx.pool.snapshotAllSummaries(shouldStop);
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
        message: error instanceof Error ? error.message : String(error),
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
    const models = this.#ctx.models();
    const dreamerChoice = this.#ctx.knobs.current().modelSlots.dreamer;
    const projectStats: ProjectDiagnostic[] = await Promise.all(
      projects.map(async (project) => {
        const handle = this.#ctx.pool.getOpenHandle(project.id);
        if (handle === undefined) {
          const cached = this.#ctx.pool.getCachedState(project.id);
          const dreamer = await describeProjectDreamer({
            state: "not_open",
            models,
            dreamerChoice,
          });
          return {
            id: project.id,
            title: project.title,
            state: "not_open",
            ...(cached === undefined ? {} : summarizeDiagnosticCounts(cached)),
            dreamerRunning: dreamer.running,
            dreamer,
          };
        }
        const state = await handle
          .snapshot()
          .then((live) => {
            this.#ctx.pool.cacheState(project.id, live);
            return live;
          })
          .catch(() => this.#ctx.pool.getCachedState(project.id));
        const dreamer = await describeProjectDreamer({
          state: "active",
          models,
          dreamerChoice,
          dreamerStatus: handle.memory.dreamer.status(),
        });
        return {
          id: project.id,
          title: project.title,
          state: "active",
          ...(state === undefined
            ? { runningTickets: 0, totalTickets: 0, pendingInbox: 0 }
            : summarizeDiagnosticCounts(state)),
          dreamerRunning: dreamer.running,
          dreamer,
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
