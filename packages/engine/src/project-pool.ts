import { readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { Report, Storage } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  type AssertReadyFn,
  deriveProjectActivitySummary,
  inspectProjectSession,
  openProject as openCoreProject,
  type ProjectHandle,
  storageHasUnfinishedWork,
} from "@eevee/core";
import type { McpView } from "@eevee/mcp";
import type {
  ProjectActivitySummary,
  ProjectDetail,
  ProjectId,
  ProjectSummary,
} from "@eevee/protocol";
import { notify, type ProjectActivityEvent } from "./activity-events.ts";
import { createAssetReader } from "./asset-reader.ts";
import {
  checkSession,
  createSession,
  type DataDirLayout,
  prepareProjectDirectory,
} from "./data-dir.ts";
import type { EngineKnobs } from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import type { EngineMcpRuntime, ProjectMcpBinding } from "./mcp-runtime.ts";
import {
  createProjectConfigSource,
  type EngineProjectConfigSource,
  type EngineProjectSnapshot,
  readEngineProjectSnapshot,
} from "./project-config-source.ts";
import { createProjectAssertReady } from "./readiness.ts";
import { openRouterIndex } from "./router-index.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";
import type { EngineStore, ProjectDeletion } from "./store.ts";
import { isDeletedWorkspaceFile } from "./workspace-git.ts";

const RECOVERY_CONCURRENCY = 4;
const DEFAULT_PROJECT_IDLE_MS = 5 * 60_000;

export type OpenProjectStorage = (
  sessionDbPath: string,
  project: ProjectSummary,
) => Promise<Storage>;

type ProjectLease = Disposable & {
  readonly handle: ProjectHandle;
  readonly release: () => void;
};

type ProjectPoolDeps = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly requireProject: (projectId: ProjectId) => ProjectDetail;
  readonly mcp: EngineMcpRuntime;
  readonly models: () => Models;
  readonly subscribeModels?: (listener: () => void) => () => void;
  readonly knobs: EngineKnobs;
  readonly userHomeDir?: string | null;
  readonly openProjectStorage?: OpenProjectStorage;
  readonly projectIdleMs?: number;
  readonly onFileWritten?: (path: string) => void;
  readonly onReport?: (projectId: ProjectId, report: Report) => void;
  readonly onPumpError?: (projectId: ProjectId, error: unknown) => void;
};

type OpenProject = {
  readonly handle: ProjectHandle;
  readonly config: EngineProjectConfigSource;
  readonly mcp: ProjectMcpBinding;
  readonly assets: ReturnType<typeof createAssetReader>;
  leases: number;
  usedAt: number;
  stopState?: () => void;
  onReleased?: () => void;
};

function lease(open: OpenProject): ProjectLease {
  open.leases += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    open.leases -= 1;
    open.usedAt = Date.now();
    if (open.leases === 0) open.onReleased?.();
  };
  return { handle: open.handle, release, [Symbol.dispose]: release };
}

export class ProjectPool {
  readonly #deps: ProjectPoolDeps;
  readonly #assertReady: AssertReadyFn;
  readonly #idleMs: number;
  readonly #open = new Map<ProjectId, OpenProject>();
  readonly #opening = new Map<ProjectId, Promise<void>>();
  readonly #lifecycle = new KeyedSerialQueue();
  readonly #activityListeners = new Set<(event: ProjectActivityEvent) => void>();
  readonly #idleSweep: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(deps: ProjectPoolDeps) {
    this.#deps = deps;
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

  notifyProjectUpdated(projectId: ProjectId): void {
    notify(this.#activityListeners, { type: "updated", projectId });
  }

  subscribeActivity(listener: (event: ProjectActivityEvent) => void): () => void {
    if (this.#closed) return () => {};
    this.#activityListeners.add(listener);
    return () => this.#activityListeners.delete(listener);
  }

  isProjectOpen(projectId: ProjectId): boolean {
    return this.#open.has(projectId);
  }

  getOpenHandle(projectId: ProjectId): ProjectHandle | undefined {
    return this.#open.get(projectId)?.handle;
  }

  getOpenMcpView(projectId: ProjectId): McpView | undefined {
    return this.#open.get(projectId)?.mcp.view;
  }

  projectSnapshot(projectId: ProjectId): EngineProjectSnapshot {
    const open = this.#open.get(projectId);
    if (open !== undefined) return open.config.snapshot();
    return readEngineProjectSnapshot(
      this.#deps.store,
      this.#deps.knobs,
      this.#deps.requireProject(projectId),
    );
  }

  async acquireProject(projectId: ProjectId): Promise<ProjectLease> {
    this.#deps.requireProject(projectId);
    const open = this.#open.get(projectId);
    if (open) return lease(open);
    await this.#openOnce(projectId);
    this.#deps.requireProject(projectId);
    const current = this.#open.get(projectId);
    if (!current) throw new EngineError("project_closed", "Project closed while opening");
    return lease(current);
  }

  async withProject<T>(
    projectId: ProjectId,
    run: (project: ProjectHandle) => T | Promise<T>,
  ): Promise<T> {
    using project = await this.acquireProject(projectId);
    return await run(project.handle);
  }

  async deleteProject(
    projectId: ProjectId,
    remove: (deletion: ProjectDeletion) => Promise<void>,
  ): Promise<void> {
    this.#deps.requireProject(projectId);
    const paths = prepareProjectDirectory(this.#deps.layout, projectId);
    checkSession(paths.dir, projectId, this.#deps.store.sessionInitialized(projectId));
    if (readdirSync(paths.workDir).length) {
      throw new EngineError(
        "project_files_present",
        `Move files out of ${paths.workDir} before deleting this project.`,
        {
          params: { path: paths.workDir },
        },
      );
    }
    const deletion = this.#deps.store.markProjectDeleting(projectId);
    if (!deletion) throw new EngineError("project_not_found", `Unknown project ${projectId}`);
    const open = this.#retire(projectId);
    notify(this.#activityListeners, { type: "removed", projectId });
    return this.#lifecycle.enqueue(projectId, async () => {
      if (open) await this.#dispose(open);
      if (!open || open.leases === 0) return remove(deletion);
      open.onReleased = () => {
        if (this.#closed) return;
        void this.#lifecycle
          .enqueue(projectId, () => remove(deletion))
          .catch((error) => this.#report(projectId, error));
      };
    });
  }

  async recoverProjects(): Promise<void> {
    const pending = this.#deps.store.listProjects();
    const errors: unknown[] = [];
    const recoverNext = async (): Promise<void> => {
      for (
        let project = pending.shift();
        project !== undefined && !this.#closed;
        project = pending.shift()
      ) {
        try {
          await this.#recoverProject(project);
        } catch (error) {
          errors.push(error);
        }
      }
    };
    await Promise.all(Array.from({ length: RECOVERY_CONCURRENCY }, recoverNext));
    if (errors.length > 0) {
      throw new AggregateError(errors, `Failed to recover ${errors.length} project(s)`);
    }
  }

  async #recoverProject(project: ProjectSummary): Promise<void> {
    const { id } = project;
    const unfinished = await this.#lifecycle.enqueue(id, () => this.#hasUnfinishedWork(project));
    if (!unfinished || !this.#recoverable(id)) return;
    const recovered = await this.acquireProject(id);
    recovered.release();
  }

  #recoverable(id: ProjectId): boolean {
    return !this.#closed && !this.#open.has(id) && this.#deps.store.getProject(id) !== undefined;
  }

  async #hasUnfinishedWork(project: ProjectSummary): Promise<boolean> {
    if (!this.#recoverable(project.id)) return false;
    const { sessionDb, dir } = prepareProjectDirectory(this.#deps.layout, project.id);
    const initialized = this.#deps.store.sessionInitialized(project.id);
    if (!checkSession(dir, project.id, false)) {
      if (initialized) console.warn(`Missing project session: ${sessionDb}`);
      return false;
    }
    const storage = await this.#storageFactory()(sessionDb, project);
    try {
      await inspectProjectSession(storage, project.id, !initialized);
      return await storageHasUnfinishedWork(storage, BACKGROUND_CONTEXT);
    } finally {
      await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
    }
  }

  snapshotAllSummaries(): Record<string, ProjectActivitySummary> {
    return Object.fromEntries(
      this.#deps.store.listProjectActivities().map((activity) => [activity.projectId, activity]),
    );
  }

  async configApplied(projectId?: ProjectId): Promise<void> {
    const wait = async (id: ProjectId, open: OpenProject | undefined) => {
      if (!open) return;
      using project = lease(open);
      const { handle } = project;
      const target = handle.configStatus.desiredGeneration;
      await open.mcp.view.applied();
      if (this.#open.get(id) === open) await handle.configApplied();
      if (this.#open.get(id) !== open) {
        if (projectId === undefined) return;
        this.#deps.requireProject(id);
        throw new EngineError("project_closed", "Project closed while applying settings");
      }
      if (handle.configStatus.appliedGeneration < target)
        throw new EngineError("config_pending", "Project settings have not been applied");
    };
    if (projectId !== undefined) return wait(projectId, this.#open.get(projectId));
    await Promise.all([...this.#open].map(([id, open]) => wait(id, open)));
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#idleSweep);
    this.#activityListeners.clear();
    for (const id of this.#open.keys()) {
      void this.#lifecycle
        .enqueue(id, () => this.#close(id))
        .catch((error) => this.#report(id, error));
    }
    await this.#lifecycle.drainAll();
  }

  #report(projectId: ProjectId, error: unknown): void {
    try {
      (this.#deps.onPumpError ?? console.error)(projectId, error);
    } catch (reportError) {
      console.error(reportError);
    }
  }

  #saveActivity(summary: ProjectActivitySummary): void {
    try {
      if (this.#deps.store.saveProjectActivity(summary)) {
        notify(this.#activityListeners, { type: "summary", projectId: summary.projectId, summary });
      }
    } catch (error) {
      this.#report(summary.projectId, error);
    }
  }

  #expired(open: OpenProject): boolean {
    return open.leases === 0 && Date.now() - open.usedAt >= this.#idleMs;
  }

  #evictIdle(): void {
    for (const [id, open] of this.#open) {
      if (!this.#expired(open) || this.#lifecycle.has(id)) continue;
      void this.#lifecycle
        .enqueue(id, async () => {
          if (this.#open.get(id) !== open || !this.#expired(open)) return;
          const evictable = await open.handle.canEvict().catch(() => false);
          if (evictable && this.#open.get(id) === open && this.#expired(open)) {
            await this.#close(id);
          }
        })
        .catch((error) => this.#report(id, error));
    }
  }

  #openOnce(projectId: ProjectId): Promise<void> {
    const pending = this.#opening.get(projectId);
    if (pending) return pending;
    const opening = this.#lifecycle.enqueue(projectId, async () => {
      try {
        await this.#openNow(this.#deps.requireProject(projectId));
      } finally {
        this.#opening.delete(projectId);
      }
    });
    this.#opening.set(projectId, opening);
    return opening;
  }

  #attach(projectId: ProjectId, open: OpenProject): void {
    this.#open.set(projectId, open);
    open.stopState = open.handle.subscribe((state) => {
      if (this.#open.get(projectId) !== open) return;
      open.usedAt = Date.now();
      this.#saveActivity(deriveProjectActivitySummary(state));
    });
    open.handle.harness.subscribeClose(() => {
      if (this.#open.get(projectId) !== open) return;
      this.#retire(projectId);
      void this.#lifecycle
        .enqueue(projectId, async () => {
          await this.#dispose(open);
        })
        .catch((error) => this.#report(projectId, error));
    });
  }

  #retire(projectId: ProjectId): OpenProject | undefined {
    const open = this.#open.get(projectId);
    this.#open.delete(projectId);
    open?.stopState?.();
    return open;
  }

  async #close(projectId: ProjectId): Promise<void> {
    const open = this.#retire(projectId);
    if (!open) return;
    const state = await open.handle.snapshot().catch(() => undefined);
    try {
      await this.#dispose(open);
    } finally {
      if (state !== undefined) this.#saveActivity(deriveProjectActivitySummary(state));
    }
  }

  async #dispose(open: OpenProject): Promise<void> {
    open.config.close();
    try {
      await open.handle.close();
    } finally {
      await Promise.all([open.mcp.close(), open.assets.close()]);
    }
  }

  #storageFactory(): OpenProjectStorage {
    return (
      this.#deps.openProjectStorage ?? ((sessionDbPath) => openNodeSqliteStorage(sessionDbPath))
    );
  }

  async #openNow(project: ProjectSummary): Promise<void> {
    const { layout, store, mcp, knobs } = this.#deps;
    const paths = prepareProjectDirectory(layout, project.id);
    const initialized = store.sessionInitialized(project.id);
    const hasSession = checkSession(paths.dir, project.id, initialized);
    const assets = createAssetReader(paths.dir);
    const config = createProjectConfigSource(store, knobs, project.id, this.#deps.subscribeModels);
    let storage: Storage | undefined;
    let mcpBinding: ProjectMcpBinding | undefined;
    let handle: ProjectHandle | undefined;
    try {
      config.current();
      if (!hasSession) createSession(paths.sessionDb, project.id);
      storage = await this.#storageFactory()(paths.sessionDb, project);
      await mkdir(paths.logsDir, { recursive: true });
      this.#deps.requireProject(project.id);
      mcpBinding = mcp.bindProject(project.id, config);
      handle = await openCoreProject(storage, {
        projectId: project.id,
        allowSessionCreation: !initialized,
        config,
        models: this.#deps.models,
        isDeletedWorkspaceFile,
        onFileWritten: this.#deps.onFileWritten,
        openRouterIndex: () => openRouterIndex(paths.routerIndex),
        openAsset: assets.open,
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
      this.#deps.requireProject(project.id);
      if (!initialized) store.markSessionInitialized(project.id);
      this.#attach(project.id, {
        handle,
        config,
        mcp: mcpBinding,
        assets,
        leases: 0,
        usedAt: Date.now(),
      });
    } catch (error) {
      config.close();
      if (handle) await handle.close().catch(() => undefined);
      else await storage?.close(BACKGROUND_CONTEXT).catch(() => undefined);
      await Promise.all([mcpBinding?.close(), assets.close()]);
      throw error;
    }
  }
}
