import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { CommitObservation, Report, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  type AssertReadyFn,
  deriveProjectActivitySummary,
  openProject as openCoreProject,
  type ProjectHandle,
} from "@eevee/core";
import type { McpView } from "@eevee/mcp";
import type {
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  ProjectSummary,
} from "@eevee/protocol";
import { type DataDirLayout, projectPaths } from "./data-dir.ts";
import {
  type EngineKnobs,
  MAX_HIBERNATE_SWEEP_MS,
  MIN_HIBERNATE_SWEEP_MS,
} from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import type { EngineMcpRuntime } from "./mcp-runtime.ts";
import {
  createProjectConfigSource,
  type EngineProjectConfigSource,
} from "./project-config-source.ts";
import { createProjectAssertReady } from "./readiness.ts";
import type { EngineStore } from "./store.ts";

export type PoolStateEvent =
  | { readonly type: "state"; readonly projectId: string; readonly state: ProjectState }
  | { readonly type: "removed"; readonly projectId: string };

const POOL_CONCURRENCY = 4;

function emptyProjectState(projectId: ProjectId): ProjectState {
  return {
    projectId,
    version: 0,
    router: { activity: "idle" },
    tickets: [],
    inbox: [],
  };
}

function projectStateSignature(state: ProjectState): string {
  return JSON.stringify({
    projectId: state.projectId,
    router: state.router,
    tickets: state.tickets,
    inbox: state.inbox,
  });
}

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
  readonly mcp: McpView;
  readonly observation: CommitObservation;
  lastActivityAt: number;
  stopStateFeed: (() => void) | undefined;
};

class ProjectSlot {
  open: OpenProject | undefined;
  streams = 0;
  deleting = false;
  #pending = 0;
  #tail: Promise<unknown> = Promise.resolve();

  get idle(): boolean {
    return this.open === undefined && this.streams === 0 && !this.deleting && this.#pending === 0;
  }

  run<T>(transition: () => Promise<T>): Promise<T> {
    this.#pending += 1;
    const result = this.#tail.then(transition).finally(() => {
      this.#pending -= 1;
    });
    this.#tail = result.catch(() => undefined);
    return result;
  }

  touch(): void {
    if (this.open !== undefined) this.open.lastActivityAt = Date.now();
  }
}

function projectNotFound(projectId: string): EngineError {
  return new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
}

export class ProjectPool {
  readonly #deps: ProjectPoolDeps;
  readonly #assertReady: AssertReadyFn;
  readonly #slots = new Map<string, ProjectSlot>();
  readonly #stateListeners = new Set<(event: PoolStateEvent) => void>();
  readonly #stateCache = new Map<
    string,
    { readonly state: ProjectState; readonly signature: string }
  >();
  readonly #unsubscribeStore: () => void;
  #hibernateTimer: ReturnType<typeof setInterval> | undefined;
  #hibernateIdleMs = 0;
  #closed = false;

  constructor(deps: ProjectPoolDeps) {
    this.#deps = deps;
    this.#assertReady = createProjectAssertReady({
      models: deps.models,
      knobs: deps.knobs,
    });
    this.#unsubscribeStore = deps.store.subscribe((change) => {
      if (change.scope === "global") this.#syncHibernateSweeper();
    });
    this.#syncHibernateSweeper();
  }

  getCachedState(projectId: string): ProjectState | undefined {
    return this.#stateCache.get(projectId)?.state;
  }

  cacheState(projectId: string, state: ProjectState): void {
    if (this.#closed || this.isDeleting(projectId)) return;
    this.#recordAndEmitState(projectId, state);
  }

  notifyProjectCreated(projectId: ProjectId): void {
    if (this.#closed || this.isDeleting(projectId)) return;
    this.#recordAndEmitState(projectId, emptyProjectState(projectId));
  }

  subscribeStateEvents(listener: (event: PoolStateEvent) => void): () => void {
    if (this.#closed) return () => {};
    this.#stateListeners.add(listener);
    if (this.#stateListeners.size === 1) {
      for (const [projectId, slot] of this.#slots) this.#attachStateFeed(projectId, slot);
    }
    return () => {
      this.#stateListeners.delete(listener);
      if (this.#stateListeners.size === 0) this.#stopStateFeeds();
    };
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

  touch(projectId: string): void {
    this.#slots.get(projectId)?.touch();
  }

  acquireStream(projectId: string): () => void {
    const slot = this.#slot(projectId);
    slot.streams += 1;
    slot.touch();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      slot.streams -= 1;
      slot.touch();
      this.#prune(projectId, slot);
    };
  }

  async openProject(projectId: string): Promise<ProjectHandle> {
    this.#assertNotClosed();
    const existing = this.#slots.get(projectId);
    if (existing?.deleting) throw projectNotFound(projectId);
    if (existing?.open !== undefined) {
      existing.touch();
      return existing.open.handle;
    }
    this.#requireProject(projectId);
    const slot = existing ?? this.#slot(projectId);
    return this.#run(projectId, slot, async () => {
      this.#assertNotClosed();
      if (slot.deleting) throw projectNotFound(projectId);
      if (slot.open === undefined) {
        slot.open = await this.#openNow(this.#requireProject(projectId), slot);
        this.#attachStateFeed(projectId, slot);
      }
      slot.touch();
      return slot.open.handle;
    });
  }

  async deleteProject(projectId: string, remove: () => Promise<void>): Promise<void> {
    const slot = this.#slot(projectId);
    if (slot.deleting) throw projectNotFound(projectId);
    slot.deleting = true;
    try {
      await slot.run(async () => {
        await this.#close(projectId, slot);
        await remove();
        this.#emitProjectRemoved(projectId);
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
        const cached = !this.isProjectOpen(projectId) ? this.getCachedState(projectId) : undefined;
        if (cached !== undefined) {
          resolved[index] = deriveProjectActivitySummary(cached);
          return;
        }
        try {
          const handle = await this.openProject(projectId);
          const state = await handle.state(BACKGROUND_CONTEXT);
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

  async hibernateIdleProjects(now = Date.now()): Promise<string[]> {
    if (this.#closed) return [];
    const idleMs = this.#deps.knobs.idleHibernateMs();
    if (idleMs <= 0) return [];

    const hibernated: string[] = [];
    for (const [projectId, slot] of [...this.#slots]) {
      if (this.#closed) break;
      if (!this.#isIdle(slot, now, idleMs)) continue;
      const closed = await this.#run(projectId, slot, () =>
        this.#hibernate(projectId, slot, now, idleMs),
      );
      if (closed) hibernated.push(projectId);
    }
    return hibernated;
  }

  async configApplied(projectId?: string): Promise<void> {
    const slots =
      projectId === undefined ? [...this.#slots.values()] : [this.#slots.get(projectId)];
    await Promise.all(slots.map((slot) => slot?.open?.handle.configApplied()));
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    this.#unsubscribeStore();
    this.#stopStateFeeds();
    this.#stateListeners.clear();
    this.#stateCache.clear();
    this.#syncHibernateSweeper();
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

  #prune(projectId: string, slot: ProjectSlot): void {
    if (slot.idle && this.#slots.get(projectId) === slot) this.#slots.delete(projectId);
  }

  #assertNotClosed(): void {
    if (this.#closed) throw new EngineError(503, "engine_closed", "Engine is closing");
  }

  #requireProject(projectId: string): ProjectSummary {
    if (this.isDeleting(projectId)) throw projectNotFound(projectId);
    const project = this.#deps.store.getProject(projectId);
    if (project === undefined) throw projectNotFound(projectId);
    return project;
  }

  #isIdle(slot: ProjectSlot, now: number, idleMs: number): boolean {
    const open = slot.open;
    return (
      open !== undefined &&
      !this.#closed &&
      !slot.deleting &&
      slot.streams === 0 &&
      now - open.lastActivityAt >= idleMs &&
      !open.handle.harness.wake().active
    );
  }

  async #hibernate(
    projectId: string,
    slot: ProjectSlot,
    now: number,
    idleMs: number,
  ): Promise<boolean> {
    const open = slot.open;
    if (open === undefined || !this.#isIdle(slot, now, idleMs)) return false;
    try {
      const inspection = await open.handle.harness.inspect(BACKGROUND_CONTEXT);
      if (inspection.tasks.length > 0 || inspection.submissions.length > 0) return false;
    } catch {
      return false;
    }
    try {
      const state = await open.handle.state(BACKGROUND_CONTEXT);
      if (!this.#closed && !slot.deleting) this.#recordAndEmitState(projectId, state);
    } catch {}
    if (!this.#isIdle(slot, now, idleMs)) return false;
    await this.#close(projectId, slot);
    return true;
  }

  #syncHibernateSweeper(): void {
    const idleMs = this.#closed ? 0 : this.#deps.knobs.idleHibernateMs();
    if (idleMs === this.#hibernateIdleMs) return;
    this.#hibernateIdleMs = idleMs;
    if (this.#hibernateTimer !== undefined) {
      clearInterval(this.#hibernateTimer);
      this.#hibernateTimer = undefined;
    }
    if (idleMs <= 0) return;
    const intervalMs = Math.max(MIN_HIBERNATE_SWEEP_MS, Math.min(idleMs, MAX_HIBERNATE_SWEEP_MS));
    this.#hibernateTimer = setInterval(() => {
      void this.hibernateIdleProjects();
    }, intervalMs);
    this.#hibernateTimer.unref?.();
  }

  async #close(projectId: string, slot: ProjectSlot): Promise<void> {
    const open = slot.open;
    if (open === undefined) return;
    slot.open = undefined;
    open.stopStateFeed?.();
    open.observation.detach();
    open.config.close();
    try {
      await open.handle.close();
    } finally {
      await this.#deps.mcp.closeProjectView(projectId, open.mcp);
    }
  }

  async #openNow(project: ProjectSummary, slot: ProjectSlot): Promise<OpenProject> {
    const { layout, store, mcp, knobs } = this.#deps;
    const paths = projectPaths(layout, project.id);
    await mkdir(paths.dir, { recursive: true });
    await mkdir(paths.logsDir, { recursive: true });

    const openStorage: OpenProjectStorage =
      this.#deps.openProjectStorage ?? ((sessionDbPath) => openNodeSqliteStorage(sessionDbPath));

    const storage = await openStorage(paths.sessionDb, project);
    if (project.workspaces.length === 0) {
      await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
      throw new EngineError(500, "invalid_project", `Project ${project.id} has no workspaces`);
    }

    const config = createProjectConfigSource(store, knobs, project.id);
    const mcpView = mcp.openProjectView(project.id);
    try {
      const handle = await openCoreProject(storage, {
        projectId: project.id,
        config,
        models: this.#deps.models,
        assertReady: this.#assertReady,
        mcp: mcpView,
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

      if (this.#closed || slot.deleting) {
        await handle.close().catch(() => undefined);
        throw this.#closed
          ? new EngineError(503, "engine_closed", "Engine is closing")
          : projectNotFound(project.id);
      }

      const observation = handle.harness.observeCommits({
        advance: () => slot.touch(),
        end: () => {},
      });
      return {
        handle,
        config,
        mcp: mcpView,
        observation,
        lastActivityAt: Date.now(),
        stopStateFeed: undefined,
      };
    } catch (error) {
      config.close();
      await mcp.closeProjectView(project.id, mcpView);
      await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
      throw error;
    }
  }

  #attachStateFeed(projectId: string, slot: ProjectSlot): void {
    const open = slot.open;
    if (
      open === undefined ||
      open.stopStateFeed !== undefined ||
      this.#closed ||
      slot.deleting ||
      this.#stateListeners.size === 0
    ) {
      return;
    }
    let primed = false;
    open.stopStateFeed = open.handle.subscribeState((state) => {
      if (!primed || this.#closed || slot.deleting) return;
      this.#recordAndEmitState(projectId, state);
    });
    primed = true;
  }

  #stopStateFeeds(): void {
    for (const slot of this.#slots.values()) {
      slot.open?.stopStateFeed?.();
      if (slot.open !== undefined) slot.open.stopStateFeed = undefined;
    }
  }

  #recordAndEmitState(projectId: string, state: ProjectState): void {
    const signature = projectStateSignature(state);
    const cached = this.#stateCache.get(projectId);
    if (cached !== undefined && cached.signature === signature) return;
    this.#stateCache.set(projectId, { state, signature });
    for (const listener of [...this.#stateListeners]) {
      try {
        listener({ type: "state", projectId, state });
      } catch {}
    }
  }

  #emitProjectRemoved(projectId: string): void {
    this.#stateCache.delete(projectId);
    for (const listener of [...this.#stateListeners]) {
      try {
        listener({ type: "removed", projectId });
      } catch {}
    }
  }
}
