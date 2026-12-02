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
import type {
  ProjectActivitySummary,
  ProjectId,
  ProjectState,
  ProjectSummary,
} from "@eevee/protocol";
import { type DataDirLayout, projectPaths } from "./data-dir.ts";
import {
  type EngineKnobs,
  effectiveSkillsPolicy,
  formatModelProfiles,
  MAX_HIBERNATE_SWEEP_MS,
  MIN_HIBERNATE_SWEEP_MS,
  readEngineSettings,
  readModelProfiles,
} from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import type { McpCoordinator, ProjectPoolMcpHost } from "./mcp-coordinator.ts";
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
  readonly mcp: McpCoordinator;
  readonly models: () => Models;
  readonly knobs: EngineKnobs;
  readonly userHomeDir?: string | null;
  readonly openProjectStorage?: OpenProjectStorage;
  readonly onReport?: (projectId: string, report: Report) => void;
  readonly onPumpError?: (projectId: string, error: unknown) => void;
};

type OpenProjectEntry = {
  readonly handle: ProjectHandle;
  readonly observation: CommitObservation;
  lastActivityAt: number;
};

export class ProjectPool implements ProjectPoolMcpHost {
  readonly #deps: ProjectPoolDeps;
  readonly #assertReady: AssertReadyFn;
  readonly #projects = new Map<string, OpenProjectEntry>();
  readonly #opening = new Map<string, Promise<ProjectHandle>>();
  readonly #closingProjects = new Map<string, Promise<void>>();
  readonly #deletingProjects = new Set<string>();
  readonly #streamCounts = new Map<string, number>();
  readonly #stateListeners = new Set<(event: PoolStateEvent) => void>();
  readonly #stateCache = new Map<
    string,
    { readonly state: ProjectState; readonly signature: string }
  >();
  readonly #stateUnsubs = new Map<string, () => void>();
  #hibernateTimer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(deps: ProjectPoolDeps) {
    this.#deps = deps;
    this.#assertReady = createProjectAssertReady({
      models: deps.models,
      knobs: deps.knobs,
    });
    deps.mcp.attachPool(this);
    this.#rescheduleHibernateSweeper();
  }

  getCachedState(projectId: string): ProjectState | undefined {
    return this.#stateCache.get(projectId)?.state;
  }

  cacheState(projectId: string, state: ProjectState): void {
    if (this.#closed || this.#deletingProjects.has(projectId)) return;
    this.#recordAndEmitState(projectId, state);
  }

  notifyProjectCreated(projectId: ProjectId): void {
    if (this.#closed || this.#deletingProjects.has(projectId)) return;
    this.#recordAndEmitState(projectId, emptyProjectState(projectId));
  }

  subscribeStateEvents(listener: (event: PoolStateEvent) => void): () => void {
    if (this.#closed) return () => {};
    this.#stateListeners.add(listener);
    if (this.#stateListeners.size === 1) {
      for (const [projectId, entry] of this.#projects) {
        this.#attachStateFeed(projectId, entry.handle);
      }
    }
    return () => {
      this.#stateListeners.delete(listener);
      if (this.#stateListeners.size === 0) {
        for (const unsub of this.#stateUnsubs.values()) {
          unsub();
        }
        this.#stateUnsubs.clear();
      }
    };
  }

  isProjectOpen(projectId: string): boolean {
    return this.#projects.has(projectId);
  }

  isDeleting(projectId: string): boolean {
    return this.#deletingProjects.has(projectId);
  }

  async waitForOpening(projectId: string): Promise<void> {
    const opening = this.#opening.get(projectId);
    if (opening !== undefined) {
      await opening.catch(() => undefined);
    }
  }

  openingProjectIds(): Iterable<string> {
    return this.#opening.keys();
  }

  getOpenHandle(projectId: string): ProjectHandle | undefined {
    return this.#projects.get(projectId)?.handle;
  }

  touch(projectId: string): void {
    const entry = this.#projects.get(projectId);
    if (entry !== undefined) entry.lastActivityAt = Date.now();
  }

  acquireStream(projectId: string): () => void {
    this.#streamCounts.set(projectId, (this.#streamCounts.get(projectId) ?? 0) + 1);
    this.touch(projectId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.#streamCounts.get(projectId) ?? 0) - 1;
      if (next <= 0) this.#streamCounts.delete(projectId);
      else this.#streamCounts.set(projectId, next);
      this.touch(projectId);
    };
  }

  async openProject(projectId: string): Promise<ProjectHandle> {
    if (this.#closed) {
      throw new EngineError(503, "engine_closed", "Engine is closing");
    }
    if (this.#deletingProjects.has(projectId)) {
      throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
    }
    const existing = this.#projects.get(projectId);
    if (existing !== undefined) {
      existing.lastActivityAt = Date.now();
      return existing.handle;
    }

    const inFlight = this.#opening.get(projectId);
    if (inFlight !== undefined) return inFlight;

    const project = this.#requireProject(projectId);
    const opening = (async () => {
      const closing = this.#closingProjects.get(projectId);
      if (closing !== undefined) await closing.catch(() => undefined);
      if (this.#closed) {
        throw new EngineError(503, "engine_closed", "Engine is closing");
      }
      if (this.#deletingProjects.has(projectId)) {
        throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
      }
      const existingAfterClose = this.#projects.get(projectId);
      if (existingAfterClose !== undefined) {
        existingAfterClose.lastActivityAt = Date.now();
        return existingAfterClose.handle;
      }
      return this.#openProjectNow(this.#requireProject(projectId) ?? project);
    })().finally(() => {
      this.#opening.delete(projectId);
    });
    this.#opening.set(projectId, opening);
    return opening;
  }

  async deleteOpenProject(
    projectId: string,
    remove: () => Promise<void>,
    beforeClose?: () => Promise<void>,
  ): Promise<void> {
    if (this.#deletingProjects.has(projectId)) {
      throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
    }
    this.#deletingProjects.add(projectId);
    try {
      await beforeClose?.();
      const opening = this.#opening.get(projectId);
      if (opening !== undefined) await opening.catch(() => undefined);
      const closing = this.#closingProjects.get(projectId);
      if (closing !== undefined) await closing.catch(() => undefined);
      if (this.#projects.has(projectId)) {
        await this.#closeOpenProject(projectId);
      }
      await remove();
      this.#emitProjectRemoved(projectId);
    } finally {
      this.#deletingProjects.delete(projectId);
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

    const candidates = [...this.#projects.entries()];
    const hibernated: string[] = [];

    for (const [projectId, entry] of candidates) {
      if (this.#closed) break;
      if (!this.#isEligibleForHibernate(projectId, entry, now, idleMs)) continue;

      let inspection: Awaited<ReturnType<ProjectHandle["harness"]["inspect"]>>;
      try {
        inspection = await entry.handle.harness.inspect(BACKGROUND_CONTEXT);
      } catch {
        continue;
      }
      if (inspection.tasks.length > 0 || inspection.submissions.length > 0) continue;
      if (!this.#isEligibleForHibernate(projectId, entry, now, idleMs)) continue;

      try {
        const state = await entry.handle.state(BACKGROUND_CONTEXT);
        if (
          !this.#closed &&
          !this.#deletingProjects.has(projectId) &&
          this.#projects.get(projectId) === entry
        ) {
          this.#recordAndEmitState(projectId, state);
        }
      } catch {}

      if (!this.#isEligibleForHibernate(projectId, entry, now, idleMs)) continue;

      await this.#closeOpenProject(projectId);
      hibernated.push(projectId);
    }

    return hibernated;
  }

  #isEligibleForHibernate(
    projectId: string,
    entry: OpenProjectEntry,
    now: number,
    idleMs: number,
  ): boolean {
    return (
      !this.#closed &&
      !this.#deletingProjects.has(projectId) &&
      this.#projects.get(projectId) === entry &&
      (this.#streamCounts.get(projectId) ?? 0) === 0 &&
      now - entry.lastActivityAt >= idleMs &&
      !entry.handle.harness.wake().active
    );
  }

  async applySettingsLive(): Promise<void> {
    this.#rescheduleHibernateSweeper();
    await Promise.all(
      [...this.#projects.values()].map(async (entry) => {
        await entry.handle.reconfigureRouterModel(this.#deps.knobs.modelSlots().router);
        await entry.handle.reconfigureTools();
        entry.handle.requestPump();
      }),
    );
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    for (const unsub of this.#stateUnsubs.values()) {
      unsub();
    }
    this.#stateUnsubs.clear();
    this.#stateListeners.clear();
    this.#stateCache.clear();
    if (this.#hibernateTimer !== undefined) {
      clearInterval(this.#hibernateTimer);
      this.#hibernateTimer = undefined;
    }
    await Promise.allSettled([...this.#opening.values()]);
    await Promise.allSettled([...this.#closingProjects.values()]);
    const entries = [...this.#projects.entries()];
    this.#projects.clear();
    for (const [, entry] of entries) {
      entry.observation.detach();
    }
    await this.#deps.mcp.closeAllProjects((handle) => handle.close());
  }

  #requireProject(projectId: string): ProjectSummary {
    if (this.#deletingProjects.has(projectId)) {
      throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
    }
    const project = this.#deps.store.getProject(projectId);
    if (project === undefined) {
      throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
    }
    return project;
  }

  #rescheduleHibernateSweeper(): void {
    if (this.#hibernateTimer !== undefined) {
      clearInterval(this.#hibernateTimer);
      this.#hibernateTimer = undefined;
    }
    if (this.#closed) return;
    const idleMs = this.#deps.knobs.idleHibernateMs();
    if (idleMs <= 0) return;
    const intervalMs = Math.max(MIN_HIBERNATE_SWEEP_MS, Math.min(idleMs, MAX_HIBERNATE_SWEEP_MS));
    this.#hibernateTimer = setInterval(() => {
      void this.hibernateIdleProjects();
    }, intervalMs);
    this.#hibernateTimer.unref?.();
  }

  async #closeOpenProject(projectId: string): Promise<void> {
    this.#stateUnsubs.get(projectId)?.();
    this.#stateUnsubs.delete(projectId);
    const entry = this.#projects.get(projectId);
    if (entry === undefined) {
      const existingClosing = this.#closingProjects.get(projectId);
      if (existingClosing !== undefined) await existingClosing;
      await this.#deps.mcp.drainAndCloseProject(projectId, async () => {});
      return;
    }
    this.#projects.delete(projectId);
    entry.observation.detach();
    const closing = this.#deps.mcp
      .drainAndCloseProject(projectId, () => entry.handle.close())
      .finally(() => {
        if (this.#closingProjects.get(projectId) === closing) {
          this.#closingProjects.delete(projectId);
        }
      });
    this.#closingProjects.set(projectId, closing);
    await closing;
  }

  async #openProjectNow(project: ProjectSummary): Promise<ProjectHandle> {
    const { layout, store, mcp, knobs } = this.#deps;
    const paths = projectPaths(layout, project.id);
    await mkdir(paths.dir, { recursive: true });
    await mkdir(paths.logsDir, { recursive: true });

    const openStorage: OpenProjectStorage =
      this.#deps.openProjectStorage ?? ((sessionDbPath) => openNodeSqliteStorage(sessionDbPath));

    const storage = await openStorage(paths.sessionDb, project);
    const primaryWorkspace = project.workspaces[0];
    if (primaryWorkspace === undefined) {
      await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
      throw new EngineError(500, "invalid_project", `Project ${project.id} has no workspaces`);
    }

    const preparedHub = mcp.prepareProjectHub(project);
    try {
      const handle = await openCoreProject(storage, {
        projectId: project.id,
        cwd: primaryWorkspace,
        title: project.title,
        workspaces: project.workspaces,
        models: () => this.#deps.models(),
        modelSlots: () => knobs.modelSlots(),
        assertReady: this.#assertReady,
        mcpHub: preparedHub.hub,
        baseExtensionOptions: {
          globalDir: layout.root,
          ...(this.#deps.userHomeDir === undefined ? {} : { userHomeDir: this.#deps.userHomeDir }),
          skillPolicy: () => effectiveSkillsPolicy(store, project.id),
        },
        projectMeta: () => {
          const current = store.getProject(project.id) ?? project;
          return { title: current.title, workspaces: current.workspaces };
        },
        projectMemory: () => store.getProject(project.id)?.memory,
        projectEnv: () => store.getProject(project.id)?.env,
        routerInstructions: () =>
          store.getProject(project.id)?.instructions?.trim() ||
          readEngineSettings(store).routerInstructions?.trim() ||
          undefined,
        modelProfiles: () => formatModelProfiles(readModelProfiles(store)),
        modelProfileList: () => readModelProfiles(store).profiles,
        maxActiveWorkers: () => knobs.maxActiveWorkers(),
        backgroundAfterMs: () => knobs.backgroundAfterMs(),
        routerContextTokens: () => knobs.routerContextTokens(),
        routerMemoryViewRatio: () => knobs.routerMemoryViewRatio(),
        workerContextTokens: () => knobs.workerContextTokens(),
        workerKeepRecentRatio: () => knobs.workerKeepRecentRatio(),
        toolPolicy: () => knobs.toolPolicy(project.id),
        taskLogPath: (conversationId, taskId) =>
          join(paths.logsDir, `${conversationId}-${taskId}.log`),
        ...(this.#deps.onReport === undefined
          ? {}
          : { onReport: (report) => this.#deps.onReport?.(project.id, report) }),
        ...(this.#deps.onPumpError === undefined
          ? {}
          : { onPumpError: (error) => this.#deps.onPumpError?.(project.id, error) }),
      });

      if (this.#closed || this.#deletingProjects.has(project.id)) {
        await handle.close().catch(() => undefined);
        await preparedHub.cleanup();
        throw new EngineError(
          this.#closed ? 503 : 404,
          this.#closed ? "engine_closed" : "project_not_found",
          this.#closed ? "Engine is closing" : `Unknown project ${project.id}`,
        );
      }

      let entryRef: OpenProjectEntry | undefined;
      const observation = handle.harness.observeCommits({
        advance: () => {
          if (entryRef !== undefined) entryRef.lastActivityAt = Date.now();
        },
        end: () => {},
      });
      const entry: OpenProjectEntry = {
        handle,
        observation,
        lastActivityAt: Date.now(),
      };
      entryRef = entry;
      this.#projects.set(project.id, entry);
      mcp.registerOpenProject(project.id, handle, preparedHub.dedicatedHub);
      if (this.#stateListeners.size > 0) {
        this.#attachStateFeed(project.id, handle);
      }
      return handle;
    } catch (error) {
      await preparedHub.cleanup();
      await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
      throw error;
    }
  }

  #attachStateFeed(projectId: string, handle: ProjectHandle): void {
    if (
      this.#closed ||
      this.#deletingProjects.has(projectId) ||
      this.#stateListeners.size === 0 ||
      this.#stateUnsubs.has(projectId)
    ) {
      return;
    }
    let primed = false;
    const unsub = handle.subscribeState((state) => {
      if (!primed || this.#closed || this.#deletingProjects.has(projectId)) return;
      this.#recordAndEmitState(projectId, state);
    });
    primed = true;
    this.#stateUnsubs.set(projectId, unsub);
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
