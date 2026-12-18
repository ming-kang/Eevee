import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { Report, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  type AssertReadyFn,
  deriveProjectActivitySummary,
  openProject as openCoreProject,
  type ProjectHandle,
} from "@eevee/core";
import type { McpView } from "@eevee/mcp";
import type {
  EeveeEvent,
  ProjectActivitySummary,
  ProjectDetail,
  ProjectId,
  ProjectState,
  ProjectSummary,
} from "@eevee/protocol";
import { type DataDirLayout, prepareProjectDirectory } from "./data-dir.ts";
import type { EngineKnobs } from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import { EventHub, type PoolStateEvent, type ProjectFrame } from "./event-hub.ts";
import type { EngineMcpRuntime, ProjectMcpBinding } from "./mcp-runtime.ts";
import {
  createProjectConfigSource,
  type EngineProjectConfigSource,
  type EngineProjectSnapshot,
  readEngineProjectSnapshot,
} from "./project-config-source.ts";

import { createProjectAssertReady } from "./readiness.ts";
import { openRouterIndex } from "./router-index.ts";
import type { EngineStore, ProjectDeletion } from "./store.ts";

const POOL_CONCURRENCY = 4;

async function runWithConcurrency<T>(
  items: readonly T[],
  shouldStop: () => boolean,
  fn: (item: T, index: number) => Promise<void>,
  concurrency = POOL_CONCURRENCY,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(concurrency, items.length);
  let nextIndex = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && !shouldStop()) {
      const current = nextIndex;
      nextIndex += 1;
      const item = items[current];
      if (item === undefined) return;
      try {
        await fn(item, current);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

export type OpenProjectStorage = (
  sessionDbPath: string,
  project: ProjectSummary,
) => Promise<Storage>;

export type ProjectPoolDeps = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly mcp: EngineMcpRuntime;
  readonly models: () => Models;
  readonly knobs: EngineKnobs;
  readonly userHomeDir?: string | null;
  readonly openProjectStorage?: OpenProjectStorage;
  readonly onReport?: (projectId: string, report: Report) => void;
  readonly onPumpError?: (projectId: string, error: unknown) => void;
};

type OpenProject = {
  readonly handle: ProjectHandle;
  readonly config: EngineProjectConfigSource;
  readonly mcp: ProjectMcpBinding;
};

class ProjectSlot {
  open: OpenProject | undefined;
  deleting = false;
  #pending = 0;
  #tail: Promise<unknown> = Promise.resolve();

  get idle(): boolean {
    return this.open === undefined && !this.deleting && this.#pending === 0;
  }

  run<T>(transition: () => Promise<T>): Promise<T> {
    this.#pending += 1;
    const result = this.#tail.then(transition).finally(() => {
      this.#pending -= 1;
    });
    this.#tail = result.catch(() => undefined);
    return result;
  }
}

function projectNotFound(projectId: string): EngineError {
  return new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
}

export class ProjectPool {
  readonly #deps: ProjectPoolDeps;
  readonly #assertReady: AssertReadyFn;
  readonly #slots = new Map<string, ProjectSlot>();
  readonly #states = new EventHub((projectId) => this.#isLive(projectId));
  #closed = false;

  constructor(deps: ProjectPoolDeps) {
    this.#deps = deps;
    this.#assertReady = createProjectAssertReady({
      models: deps.models,
      knobs: deps.knobs,
    });
  }

  getCachedState(projectId: string): ProjectState | undefined {
    return this.#states.get(projectId);
  }

  cacheState(projectId: string, state: ProjectState): void {
    this.#states.record(projectId, state);
  }

  notifyProjectCreated(projectId: ProjectId): void {
    this.#states.created(projectId);
  }

  subscribeStateEvents(listener: (event: PoolStateEvent) => void): () => void {
    return this.#states.subscribe(listener);
  }

  subscribeProjectFrames(projectId: string, listener: (frame: ProjectFrame) => void): () => void {
    return this.#states.subscribeProject(projectId, listener);
  }

  replayEvents(projectId: string, after: number): EeveeEvent[] | undefined {
    return this.#states.replay(projectId, after);
  }

  isProjectOpen(projectId: string): boolean {
    return this.#slots.get(projectId)?.open !== undefined;
  }

  isDeleting(projectId: string): boolean {
    return this.#slots.get(projectId)?.deleting ?? false;
  }

  getOpenHandle(projectId: string): ProjectHandle | undefined {
    return this.#slots.get(projectId)?.open?.handle;
  }

  getOpenMcpView(projectId: string): McpView | undefined {
    return this.#slots.get(projectId)?.open?.mcp.view;
  }

  projectSnapshot(projectId: string): EngineProjectSnapshot {
    const open = this.#slots.get(projectId)?.open;
    if (open !== undefined) return open.config.snapshot();
    return readEngineProjectSnapshot(
      this.#deps.store,
      this.#deps.knobs,
      this.#requireProject(projectId),
    );
  }

  async openProject(projectId: string): Promise<ProjectHandle> {
    this.#requireProject(projectId);
    const existing = this.#slots.get(projectId);
    if (existing?.open !== undefined) {
      return existing.open.handle;
    }
    const slot = existing ?? this.#slot(projectId);
    return this.#openTransition(projectId, slot, async () => {
      if (slot.open === undefined) {
        const open = await this.#openNow(this.#requireProject(projectId));
        slot.open = open;
        this.#states.attach(projectId, open.handle);
        open.handle.harness.subscribeClose(() => {
          if (slot.open !== open) return;
          slot.open = undefined;
          void this.#run(projectId, slot, async () => {
            this.#states.detach(projectId, "reset");
            await this.#dispose(open);
          }).catch((error) => this.#deps.onPumpError?.(projectId, error));
        });
      }
      return slot.open.handle;
    });
  }

  async deleteProject<T>(
    projectId: string,
    remove: (deletion: ProjectDeletion) => Promise<T>,
  ): Promise<T> {
    const slot = this.#slot(projectId);
    if (slot.deleting) throw projectNotFound(projectId);
    slot.deleting = true;
    try {
      const deletion = this.#deps.store.markProjectDeleting(projectId);
      if (deletion === undefined) throw projectNotFound(projectId);
      this.#states.remove(projectId);
      return await slot.run(async () => {
        await this.#close(projectId, slot);
        return remove(deletion);
      });
    } finally {
      slot.deleting = false;
      this.#prune(projectId, slot);
    }
  }

  async recoverProjects(): Promise<void> {
    const projectIds = this.#deps.store.listProjectIds();
    const errors: unknown[] = [];
    await runWithConcurrency(
      projectIds,
      () => this.#closed,
      async (projectId) => {
        try {
          await this.openProject(projectId);
        } catch (error) {
          errors.push(error);
        }
      },
    );
    if (errors.length > 0) {
      throw new AggregateError(errors, `Failed to recover ${errors.length} project(s)`);
    }
  }

  async snapshotAllSummaries(
    shouldStop?: () => boolean,
  ): Promise<Record<string, ProjectActivitySummary>> {
    const projectIds = this.#deps.store.listProjectIds();
    const resolved = new Array<ProjectActivitySummary | undefined>(projectIds.length);
    await runWithConcurrency(
      projectIds,
      () => this.#closed || (shouldStop?.() ?? false),
      async (projectId, index) => {
        try {
          const handle = await this.openProject(projectId);
          const state = await handle.snapshot(BACKGROUND_CONTEXT);
          this.cacheState(projectId, state);
          resolved[index] = deriveProjectActivitySummary(state);
        } catch (error) {
          if (error instanceof EngineError && error.status === 404) {
            return;
          }
          throw error;
        }
      },
    );
    const summaries: Record<string, ProjectActivitySummary> = {};
    for (let i = 0; i < projectIds.length; i += 1) {
      const projectId = projectIds[i];
      const summary = resolved[i];
      if (projectId !== undefined && summary !== undefined) {
        summaries[projectId] = summary;
      }
    }
    return summaries;
  }

  configApplied(projectId?: string): Promise<void> {
    const slots =
      projectId === undefined ? [...this.#slots.values()] : [this.#slots.get(projectId)];
    return Promise.all(
      slots.map((slot) => {
        const open = slot?.open;
        if (open === undefined) return undefined;
        const connections = open.mcp.view.applied();
        return connections.then(() => open.handle.configApplied());
      }),
    ).then(() => undefined);
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    this.#states.close();
    await Promise.allSettled(
      [...this.#slots].map(([projectId, slot]) => slot.run(() => this.#close(projectId, slot))),
    );
  }

  #slot(projectId: string): ProjectSlot {
    let slot = this.#slots.get(projectId);
    if (slot === undefined) {
      slot = new ProjectSlot();
      this.#slots.set(projectId, slot);
    }
    return slot;
  }

  #run<T>(projectId: string, slot: ProjectSlot, transition: () => Promise<T>): Promise<T> {
    return slot.run(transition).finally(() => this.#prune(projectId, slot));
  }

  #openTransition<T>(projectId: string, slot: ProjectSlot, open: () => Promise<T>): Promise<T> {
    return this.#run(projectId, slot, async () => {
      this.#assertLive(projectId);
      const result = await open();
      this.#assertLive(projectId);
      return result;
    });
  }

  #prune(projectId: string, slot: ProjectSlot): void {
    if (slot.idle && this.#slots.get(projectId) === slot) this.#slots.delete(projectId);
  }

  #isLive(projectId: string): boolean {
    return !this.#closed && !this.isDeleting(projectId);
  }

  #assertLive(projectId: string): void {
    if (this.#closed) throw new EngineError(503, "engine_closed", "Engine is closing");
    if (this.isDeleting(projectId)) throw projectNotFound(projectId);
  }

  #requireProject(projectId: string): ProjectDetail {
    this.#assertLive(projectId);
    const project = this.#deps.store.getProject(projectId);
    if (project === undefined) throw projectNotFound(projectId);
    return project;
  }

  async #close(projectId: string, slot: ProjectSlot): Promise<void> {
    const open = slot.open;
    if (open === undefined) return;
    slot.open = undefined;
    this.#states.detach(projectId);
    await this.#dispose(open);
  }

  async #dispose(open: OpenProject): Promise<void> {
    open.config.close();
    try {
      await open.handle.close();
    } finally {
      await open.mcp.close();
    }
  }

  async #openNow(project: ProjectSummary): Promise<OpenProject> {
    const { layout, store, mcp, knobs } = this.#deps;
    const paths = prepareProjectDirectory(layout, project.id, "open");
    await mkdir(paths.logsDir, { recursive: true });

    const openStorage: OpenProjectStorage =
      this.#deps.openProjectStorage ?? ((sessionDbPath) => openNodeSqliteStorage(sessionDbPath));

    const config = createProjectConfigSource(store, knobs, project.id);
    try {
      config.current();
    } catch (error) {
      config.close();
      throw error;
    }
    let storage: Storage | undefined;
    let mcpBinding: ProjectMcpBinding | undefined;
    try {
      storage = await openStorage(paths.sessionDb, project);
      this.#assertLive(project.id);
      mcpBinding = mcp.bindProject(project.id, config);
      const handle = await openCoreProject(storage, {
        projectId: project.id,
        config,
        models: this.#deps.models,
        openMemoryIndex: () => openRouterIndex(paths.memoryIndex),
        assertReady: this.#assertReady,
        mcp: mcpBinding.view,
        contextDirs: {
          globalDir: layout.root,
          ...(this.#deps.userHomeDir === undefined ? {} : { userHomeDir: this.#deps.userHomeDir }),
        },
        taskLogPath: (conversationId, taskId) =>
          join(paths.logsDir, `${conversationId}-${taskId}.log`),
        ...(this.#deps.onReport === undefined
          ? {}
          : { onReport: (report) => this.#deps.onReport?.(project.id, report) }),
        ...(this.#deps.onPumpError === undefined
          ? {}
          : { onError: (error) => this.#deps.onPumpError?.(project.id, error) }),
      });

      return {
        handle,
        config,
        mcp: mcpBinding,
      };
    } catch (error) {
      config.close();
      await mcpBinding?.close();
      await storage?.close(BACKGROUND_CONTEXT).catch(() => undefined);
      throw error;
    }
  }
}
