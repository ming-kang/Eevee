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
  ProjectActivitySummary,
  ProjectDetail,
  ProjectId,
  ProjectState,
  ProjectSummary,
} from "@eevee/protocol";
import { canInitializeSession, type DataDirLayout, prepareProjectDirectory } from "./data-dir.ts";
import type { EngineKnobs } from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import { EventHub, notify, type ProjectActivityEvent, type ProjectFrame } from "./event-hub.ts";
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

const RECOVERY_CONCURRENCY = 4;
const DEFAULT_PROJECT_IDLE_MS = 5 * 60_000;

export type OpenProjectStorage = (
  sessionDbPath: string,
  project: ProjectSummary,
) => Promise<Storage>;

type ProjectLease = {
  readonly handle: ProjectHandle;
  readonly release: () => void;
};

type ProjectPoolDeps = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly mcp: EngineMcpRuntime;
  readonly models: () => Models;
  readonly subscribeModels?: (listener: () => void) => () => void;
  readonly knobs: EngineKnobs;
  readonly userHomeDir?: string | null;
  readonly openProjectStorage?: OpenProjectStorage;
  readonly projectIdleMs?: number;
  readonly onReport?: (projectId: ProjectId, report: Report) => void;
  readonly onPumpError?: (projectId: ProjectId, error: unknown) => void;
};

type OpenProject = {
  readonly handle: ProjectHandle;
  readonly config: EngineProjectConfigSource;
  readonly mcp: ProjectMcpBinding;
  readonly activity: ActivityWriter;
};

class ActivityWriter {
  readonly #save: (summary: ProjectActivitySummary) => void;
  readonly #report: (error: unknown) => void;
  #pending?: ProjectActivitySummary;
  #timer?: ReturnType<typeof setTimeout>;
  #delay = 100;

  constructor(save: (summary: ProjectActivitySummary) => void, report: (error: unknown) => void) {
    this.#save = save;
    this.#report = report;
  }

  update(state: ProjectState): void {
    this.#pending = deriveProjectActivitySummary(state);
    if (!this.#timer) this.#flush();
  }

  stop(): void {
    clearTimeout(this.#timer);
    this.#pending = undefined;
  }

  #flush(): void {
    this.#timer = undefined;
    if (!this.#pending) return;
    try {
      this.#save(this.#pending);
      this.#pending = undefined;
      this.#delay = 100;
    } catch (error) {
      this.#timer = setTimeout(() => this.#flush(), this.#delay);
      this.#timer.unref?.();
      this.#delay = Math.min(30_000, this.#delay * 2);
      this.#report(error);
    }
  }
}

class ProjectSlot {
  open: OpenProject | undefined;
  deleting = false;
  leases = 0;
  usedAt = 0;
  #pending = 0;
  #tail: Promise<unknown> = Promise.resolve();

  get idle(): boolean {
    return this.open === undefined && !this.deleting && this.leases === 0 && this.#pending === 0;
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

function projectNotFound(projectId: ProjectId): EngineError {
  return new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
}

export class ProjectPool {
  readonly #deps: ProjectPoolDeps;
  readonly #assertReady: AssertReadyFn;
  readonly #idleMs: number;
  readonly #slots = new Map<ProjectId, ProjectSlot>();
  readonly #frames: EventHub;
  readonly #activityListeners = new Set<(event: ProjectActivityEvent) => void>();
  readonly #idleSweep: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(deps: ProjectPoolDeps) {
    this.#deps = deps;
    this.#frames = new EventHub((id, error) => this.#report(id, error));
    this.#assertReady = createProjectAssertReady({
      models: deps.models,
      knobs: deps.knobs,
    });
    this.#idleMs = deps.projectIdleMs ?? DEFAULT_PROJECT_IDLE_MS;
    if (this.#idleMs > 0 && Number.isFinite(this.#idleMs)) {
      this.#idleSweep = setInterval(() => this.#evictIdle(), this.#idleMs);
      this.#idleSweep.unref?.();
    }
  }

  notifyProjectCreated(projectId: ProjectId): void {
    const summary = this.#deps.store.getProjectActivity(projectId);
    if (summary !== undefined) {
      notify(this.#activityListeners, { type: "summary", projectId, summary });
    }
  }

  subscribeActivity(listener: (event: ProjectActivityEvent) => void): () => void {
    if (this.#closed) return () => {};
    this.#activityListeners.add(listener);
    return () => this.#activityListeners.delete(listener);
  }

  subscribeProjectFrames(
    projectId: ProjectId,
    listener: (frame: ProjectFrame) => void,
  ): () => void {
    return this.#frames.subscribeProject(projectId, listener);
  }

  isProjectOpen(projectId: ProjectId): boolean {
    return this.#slots.get(projectId)?.open !== undefined;
  }

  isDeleting(projectId: ProjectId): boolean {
    return this.#slots.get(projectId)?.deleting ?? false;
  }

  getOpenHandle(projectId: ProjectId): ProjectHandle | undefined {
    return this.#slots.get(projectId)?.open?.handle;
  }

  getOpenMcpView(projectId: ProjectId): McpView | undefined {
    return this.#slots.get(projectId)?.open?.mcp.view;
  }

  projectSnapshot(projectId: ProjectId): EngineProjectSnapshot {
    const open = this.#slots.get(projectId)?.open;
    if (open !== undefined) return open.config.snapshot();
    return readEngineProjectSnapshot(
      this.#deps.store,
      this.#deps.knobs,
      this.#requireProject(projectId),
    );
  }

  acquireProject(projectId: ProjectId): Promise<ProjectLease> {
    return this.#enter(projectId, true);
  }

  async openProject(projectId: ProjectId): Promise<ProjectHandle> {
    return (await this.#enter(projectId, false)).handle;
  }

  async deleteProject<T>(
    projectId: ProjectId,
    remove: (deletion: ProjectDeletion) => Promise<T>,
  ): Promise<T> {
    const slot = this.#slot(projectId);
    if (slot.deleting) throw projectNotFound(projectId);
    slot.deleting = true;
    try {
      const deletion = this.#deps.store.markProjectDeleting(projectId);
      if (deletion === undefined) throw projectNotFound(projectId);
      this.#frames.detach(projectId, "removed");
      notify(this.#activityListeners, { type: "removed", projectId });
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
    const pending = this.#deps.store.listRecoveryProjectIds();
    const errors: unknown[] = [];
    const recoverNext = async (): Promise<void> => {
      for (let id = pending.shift(); id !== undefined && !this.#closed; id = pending.shift()) {
        await this.openProject(id).catch((error: unknown) => errors.push(error));
      }
    };
    await Promise.all(Array.from({ length: RECOVERY_CONCURRENCY }, recoverNext));
    if (errors.length > 0) {
      throw new AggregateError(errors, `Failed to recover ${errors.length} project(s)`);
    }
  }

  snapshotAllSummaries(): Record<string, ProjectActivitySummary> {
    return Object.fromEntries(
      this.#deps.store.listProjectActivities().map((activity) => [activity.projectId, activity]),
    );
  }

  async configApplied(projectId?: ProjectId): Promise<void> {
    const wait = async (id: ProjectId, slot: ProjectSlot | undefined) => {
      const open = slot?.open;
      if (!slot || !open || slot.deleting) return;
      const { handle, release } = this.#use(id, slot, open, true);
      const target = handle.configStatus.desiredGeneration;
      try {
        await open.mcp.view.applied();
        if (slot.open === open && !slot.deleting) await handle.configApplied();
        if (slot.open !== open || slot.deleting) {
          if (projectId === undefined) return;
          this.#assertLive(id);
          if (!this.#deps.store.getProject(id)) throw projectNotFound(id);
          throw new EngineError(503, "project_closed", "Project closed while applying settings");
        }
        if (handle.configStatus.appliedGeneration < target)
          throw new EngineError(503, "config_pending", "Project settings have not been applied");
      } finally {
        release();
      }
    };
    if (projectId !== undefined) return wait(projectId, this.#slots.get(projectId));
    await Promise.all([...this.#slots].map(([id, slot]) => wait(id, slot)));
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#idleSweep);
    this.#frames.close();
    this.#activityListeners.clear();
    await Promise.allSettled(
      [...this.#slots].map(([projectId, slot]) => slot.run(() => this.#close(projectId, slot))),
    );
  }

  async #enter(projectId: ProjectId, lease: boolean): Promise<ProjectLease> {
    this.#requireProject(projectId);
    const slot = this.#slot(projectId);
    if (slot.open !== undefined) return this.#use(projectId, slot, slot.open, lease);
    return this.#run(projectId, slot, async () => {
      this.#assertLive(projectId);
      const open = await this.#ensureOpen(projectId, slot);
      this.#assertLive(projectId);
      return this.#use(projectId, slot, open, lease);
    });
  }

  #use(projectId: ProjectId, slot: ProjectSlot, open: OpenProject, lease: boolean): ProjectLease {
    slot.usedAt = Date.now();
    if (!lease) return { handle: open.handle, release: () => {} };
    slot.leases += 1;
    let released = false;
    return {
      handle: open.handle,
      release: () => {
        if (released) return;
        released = true;
        slot.leases -= 1;
        slot.usedAt = Date.now();
        this.#prune(projectId, slot);
      },
    };
  }

  #report(projectId: ProjectId, error: unknown): void {
    try {
      (this.#deps.onPumpError ?? console.error)(projectId, error);
    } catch (reportError) {
      console.error(reportError);
    }
  }

  #saveActivity(summary: ProjectActivitySummary, needsRecovery: boolean): void {
    if (this.#deps.store.saveProjectActivity(summary, needsRecovery)) {
      notify(this.#activityListeners, { type: "summary", projectId: summary.projectId, summary });
    }
  }

  #expired(slot: ProjectSlot): boolean {
    return (
      slot.open !== undefined &&
      !slot.deleting &&
      slot.leases === 0 &&
      Date.now() - slot.usedAt >= this.#idleMs
    );
  }

  #evictIdle(): void {
    for (const [projectId, slot] of this.#slots) {
      if (!this.#expired(slot)) continue;
      void this.#run(projectId, slot, async () => {
        const open = slot.open;
        if (open === undefined || !this.#expired(slot)) return;
        const evictable = await open.handle.canEvict().catch(() => false);
        if (evictable && slot.open === open && this.#expired(slot)) {
          await this.#close(projectId, slot);
        }
      }).catch((error) => this.#deps.onPumpError?.(projectId, error));
    }
  }

  async #ensureOpen(projectId: ProjectId, slot: ProjectSlot): Promise<OpenProject> {
    if (slot.open !== undefined) return slot.open;
    const open = await this.#openNow(this.#requireProject(projectId));
    slot.open = open;
    this.#frames.attach(projectId, open.handle, (state) => {
      if (slot.open !== open || slot.deleting) return;
      slot.usedAt = Date.now();
      open.activity.update(state);
    });
    open.handle.harness.subscribeClose(() => {
      if (slot.open !== open) return;
      open.activity.stop();
      slot.open = undefined;
      void this.#run(projectId, slot, async () => {
        this.#frames.detach(projectId, "reset");
        await this.#dispose(open);
      }).catch((error) => this.#deps.onPumpError?.(projectId, error));
    });
    return open;
  }

  #slot(projectId: ProjectId): ProjectSlot {
    let slot = this.#slots.get(projectId);
    if (slot === undefined) {
      slot = new ProjectSlot();
      this.#slots.set(projectId, slot);
    }
    return slot;
  }

  #run<T>(projectId: ProjectId, slot: ProjectSlot, transition: () => Promise<T>): Promise<T> {
    return slot.run(transition).finally(() => this.#prune(projectId, slot));
  }

  #prune(projectId: ProjectId, slot: ProjectSlot): void {
    if (slot.idle && this.#slots.get(projectId) === slot) this.#slots.delete(projectId);
  }

  #assertLive(projectId: ProjectId): void {
    if (this.#closed) throw new EngineError(503, "engine_closed", "Engine is closing");
    if (this.isDeleting(projectId)) throw projectNotFound(projectId);
  }

  #requireProject(projectId: ProjectId): ProjectDetail {
    this.#assertLive(projectId);
    const project = this.#deps.store.getProject(projectId);
    if (project === undefined) throw projectNotFound(projectId);
    return project;
  }

  async #close(projectId: ProjectId, slot: ProjectSlot): Promise<void> {
    const open = slot.open;
    if (open === undefined) return;
    open.activity.stop();
    slot.open = undefined;
    this.#frames.detach(projectId);
    if (slot.deleting) {
      await this.#dispose(open);
      return;
    }
    const [state, dirty] = await Promise.all([
      open.handle.snapshot(BACKGROUND_CONTEXT).catch(() => undefined),
      open.handle.needsRecovery(BACKGROUND_CONTEXT).catch(() => true),
    ]);
    let clean = false;
    try {
      clean = await this.#dispose(open);
    } finally {
      if (state !== undefined) {
        try {
          this.#saveActivity(deriveProjectActivitySummary(state), dirty || !clean);
        } catch (error) {
          this.#report(projectId, error);
        }
      }
    }
  }

  async #dispose(open: OpenProject): Promise<boolean> {
    open.config.close();
    try {
      await open.handle.close();
    } finally {
      await open.mcp.close();
    }
    return (await open.handle.harness.closed).kind === "closed";
  }

  async #openNow(project: ProjectSummary): Promise<OpenProject> {
    const { layout, store, mcp, knobs } = this.#deps;
    const paths = prepareProjectDirectory(layout, project.id, "open");
    await mkdir(paths.logsDir, { recursive: true });

    const openStorage: OpenProjectStorage =
      this.#deps.openProjectStorage ?? ((sessionDbPath) => openNodeSqliteStorage(sessionDbPath));

    const config = createProjectConfigSource(store, knobs, project.id, this.#deps.subscribeModels);
    try {
      config.current();
    } catch (error) {
      config.close();
      throw error;
    }
    let storage: Storage | undefined;
    let mcpBinding: ProjectMcpBinding | undefined;
    try {
      const initialized = store.sessionInitialized(project.id);
      const allowSessionCreation = canInitializeSession(paths.sessionDb, initialized);
      storage = await openStorage(paths.sessionDb, project);
      this.#assertLive(project.id);
      mcpBinding = mcp.bindProject(project.id, config);
      const handle = await openCoreProject(storage, {
        projectId: project.id,
        allowSessionCreation,
        onSessionVerified: () => {
          this.#assertLive(project.id);
          store.transaction(() => {
            if (!initialized) store.markSessionInitialized(project.id);
            store.markProjectActive(project.id);
          });
        },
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
        activity: new ActivityWriter(
          (summary) => this.#saveActivity(summary, true),
          (error) => this.#report(project.id, error),
        ),
      };
    } catch (error) {
      config.close();
      await mcpBinding?.close();
      await storage?.close(BACKGROUND_CONTEXT).catch(() => undefined);
      throw error;
    }
  }
}
