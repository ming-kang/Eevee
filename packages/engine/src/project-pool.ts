import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { Cursor, Report, Storage } from "@earendil-works/pi-durable";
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
  ProjectSummary,
} from "@eevee/protocol";
import { notify, type ProjectActivityEvent } from "./activity-events.ts";
import { type DataDirLayout, prepareProjectDirectory, projectPaths } from "./data-dir.ts";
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

const RECOVERY_CONCURRENCY = 4;
const RECOVERY_SCAN_LIMIT = 20;
const RECOVERY_TASK_STATUSES = ["pending", "running", "waiting", "completing"] as const;
const TICKET_ANCHOR_TASK_KIND = "eevee.ticket-anchor";
// Mirrors @eevee/core WorkerWakeQueueDoc; its kind is not exported across the package boundary.
const WORKER_WAKE_QUEUE_KIND = "eevee.worker-wake-queue";
const DEFAULT_PROJECT_IDLE_MS = 5 * 60_000;

async function storageHasUnfinishedWork(storage: Storage, context: Context): Promise<boolean> {
  for (const status of RECOVERY_TASK_STATUSES) {
    let cursor: Cursor | undefined;
    for (;;) {
      const page = await storage.scanTasks({ status }, RECOVERY_SCAN_LIMIT, cursor, context);
      if (page.items.some((task) => task.kind !== TICKET_ANCHOR_TASK_KIND)) return true;
      cursor = page.next;
      if (cursor === undefined) break;
    }
  }
  const queued = await storage.scanSubmissions({ status: "queued" }, 1, undefined, context);
  if (queued.items.length > 0) return true;
  const wake = await storage.findDocument(
    { scope: { kind: "session" }, kind: WORKER_WAKE_QUEUE_KIND },
    "current",
    context,
  );
  if (wake === undefined) return false;
  const document = await storage.document(wake.id, "current", context);
  const items = (document?.value as { readonly items?: unknown } | undefined)?.items;
  return Array.isArray(items) && items.length > 0;
}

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
  readonly onReport?: (projectId: ProjectId, report: Report) => void;
  readonly onPumpError?: (projectId: ProjectId, error: unknown) => void;
};

type OpenProject = {
  readonly handle: ProjectHandle;
  readonly config: EngineProjectConfigSource;
  readonly mcp: ProjectMcpBinding;
  leases: number;
  usedAt: number;
  stopState?: () => void;
};

function lease(open: OpenProject): ProjectLease {
  open.leases += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    open.leases -= 1;
    open.usedAt = Date.now();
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

  async deleteProject<T>(
    projectId: ProjectId,
    remove: (deletion: ProjectDeletion) => Promise<T>,
  ): Promise<T> {
    const deletion = this.#deps.store.markProjectDeleting(projectId);
    if (!deletion) throw new EngineError("project_not_found", `Unknown project ${projectId}`);
    const open = this.#retire(projectId);
    notify(this.#activityListeners, { type: "removed", projectId });
    return this.#lifecycle.enqueue(projectId, async () => {
      if (open) await this.#dispose(open);
      return remove(deletion);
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
    const { sessionDb } = projectPaths(this.#deps.layout, project.id);
    if (!existsSync(sessionDb)) return false;
    const storage = await this.#storageFactory()(sessionDb, project);
    try {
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
      await open.mcp.close();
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
    await mkdir(paths.logsDir, { recursive: true });

    const config = createProjectConfigSource(store, knobs, project.id, this.#deps.subscribeModels);
    let storage: Storage | undefined;
    let mcpBinding: ProjectMcpBinding | undefined;
    let handle: ProjectHandle | undefined;
    try {
      config.current();
      const initialized = store.sessionInitialized(project.id);
      if (initialized && !existsSync(paths.sessionDb)) {
        throw new Error(`Missing project session: ${paths.sessionDb}`);
      }
      storage = await this.#storageFactory()(paths.sessionDb, project);
      this.#deps.requireProject(project.id);
      mcpBinding = mcp.bindProject(project.id, config);
      handle = await openCoreProject(storage, {
        projectId: project.id,
        allowSessionCreation: !initialized,
        config,
        models: this.#deps.models,
        openRouterIndex: () => openRouterIndex(paths.routerIndex),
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
        leases: 0,
        usedAt: Date.now(),
      });
    } catch (error) {
      config.close();
      if (handle) await handle.close().catch(() => undefined);
      else await storage?.close(BACKGROUND_CONTEXT).catch(() => undefined);
      await mcpBinding?.close();
      throw error;
    }
  }
}
