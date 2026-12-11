import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import type { Report } from "@earendil-works/pi-durable";
import { MODELS_FILE, ModelRuntime } from "@eevee/agent/models";
import type { ModelSlots } from "@eevee/core";
import type { McpTransportFactory } from "@eevee/mcp";
import type { ProjectDetail } from "@eevee/protocol";
import { type DataDirLayout, dataDirLayout, resolveDataDir } from "./data-dir.ts";
import {
  createSettingsHandle,
  type EngineKnobs,
  engineKnobs,
  readEngineSettings,
  type SettingsHandle,
} from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import { createEngineMcpAccessor, type EngineMcpAccessor } from "./engine-mcp.ts";
import type { EngineMcpDeps } from "./engine-mcp-deps.ts";
import {
  createProjectsHandle,
  type ProjectsHandle,
  sweepDeletedProjects,
} from "./engine-projects.ts";
import type { ProviderDeps } from "./engine-providers.ts";
import { createProvidersHandle, type ProvidersHandle } from "./engine-providers-manage.ts";
import { createSkillsHandle, type SkillsDeps, type SkillsHandle } from "./engine-skills.ts";
import { EngineMcpRuntime } from "./mcp-runtime.ts";
import { bindProcessNetworkProxy, type ProcessNetworkProxy } from "./network-proxy.ts";
import { type OpenProjectStorage, ProjectPool } from "./project-pool.ts";
import { LoginSessionManager } from "./provider-login.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";
import { EngineStore } from "./store.ts";
import { WorkspaceFileIndex } from "./workspace-files.ts";

export type EngineOptions = {
  readonly dataDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly userHomeDir?: string | null;
  readonly models?: Models | (() => Models);
  readonly credentials?: CredentialStore;
  readonly openProjectStorage?: OpenProjectStorage;
  readonly createMcpTransport?: McpTransportFactory;
  readonly defaultModelSlots?: ModelSlots;
  readonly maxActiveWorkers?: number;
  readonly backgroundAfterMs?: number;
  readonly routerContextTokens?: number;
  readonly routerMemoryViewRatio?: number;
  readonly workerContextTokens?: number;
  readonly workerKeepRecentRatio?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly onReport?: (projectId: string, report: Report) => void;
  readonly onPumpError?: (projectId: string, error: unknown) => void;
};

export type EngineLifecycleState = {
  closed: boolean;
};

export type EngineContext = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly modelRuntime: ModelRuntime;
  readonly mcpRuntime: EngineMcpRuntime;
  readonly pool: ProjectPool;
  readonly workspaceIndex: WorkspaceFileIndex;
  readonly loginSessions: LoginSessionManager;
  readonly networkProxy: ProcessNetworkProxy;
  readonly mutationQueue: KeyedSerialQueue;
  readonly knobs: EngineKnobs;
  readonly models: () => Models;
  readonly assertOpen: () => void;
  readonly providers: ProvidersHandle;
  readonly settings: SettingsHandle;
  readonly skills: SkillsHandle;
  readonly mcp: EngineMcpAccessor;
  readonly projects: ProjectsHandle;
};

export async function disposeEngineContext(ctx: EngineContext): Promise<void> {
  ctx.workspaceIndex.clear();
  await ctx.loginSessions.close().catch(() => undefined);
  await ctx.mutationQueue.drainAll().catch(() => undefined);
  await ctx.pool.closeAll();
  await ctx.mcpRuntime.close().catch(() => undefined);
  ctx.networkProxy.dispose();
  ctx.store.close();
}

export async function openEngineContext(
  options: EngineOptions,
  state: EngineLifecycleState,
): Promise<EngineContext> {
  const root = options.dataDir ?? resolveDataDir(options.env);
  const layout = dataDirLayout(root);
  await mkdir(layout.projectsDir, { recursive: true });

  const store = EngineStore.open(layout.engineDb);
  let mcpRuntime: EngineMcpRuntime | undefined;
  let networkProxy: ProcessNetworkProxy | undefined;
  try {
    await sweepDeletedProjects(layout, store);
    const proxy = bindProcessNetworkProxy(() => readEngineSettings(store).proxy);
    networkProxy = proxy;
    store.subscribe((change) => {
      if (change.scope === "global") proxy.refresh();
    });
    const modelRuntime = await ModelRuntime.open({ dir: layout.root, env: options.env });
    mcpRuntime = new EngineMcpRuntime({
      layout,
      store,
      networkEnvironment: proxy.environment,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.createMcpTransport === undefined
        ? {}
        : { createTransport: options.createMcpTransport }),
    });
    const mcpRuntimeRef = mcpRuntime;

    const models = (): Models => {
      const override = options.models;
      if (override !== undefined) {
        return typeof override === "function" ? override() : override;
      }
      return modelRuntime.models();
    };

    const knobs = engineKnobs(
      store,
      {
        defaultModelSlots: options.defaultModelSlots,
        maxActiveWorkers: options.maxActiveWorkers,
        backgroundAfterMs: options.backgroundAfterMs,
        routerContextTokens: options.routerContextTokens,
        routerMemoryViewRatio: options.routerMemoryViewRatio,
        workerContextTokens: options.workerContextTokens,
        workerKeepRecentRatio: options.workerKeepRecentRatio,
      },
      models,
    );

    const isClosed = () => state.closed;
    const assertOpen = () => {
      if (state.closed) {
        throw new EngineError(503, "engine_closed", "Engine is closing");
      }
    };

    const loginSessions = new LoginSessionManager();
    const mutationQueue = new KeyedSerialQueue();
    const workspaceIndex = new WorkspaceFileIndex();

    let poolRef: ProjectPool | undefined;
    const findProject = (projectId: string): ProjectDetail | undefined =>
      poolRef?.isDeleting(projectId) ? undefined : store.getProject(projectId);
    const requireProject = (projectId: string): ProjectDetail => {
      const project = findProject(projectId);
      if (project === undefined) {
        throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
      }
      return project;
    };

    const pool = new ProjectPool({
      layout,
      store,
      mcp: mcpRuntimeRef,
      models,
      knobs,
      userHomeDir: options.userHomeDir,
      openProjectStorage: options.openProjectStorage,
      onReport: options.onReport,
      onPumpError: options.onPumpError,
    });
    poolRef = pool;

    const configApplied = (projectId?: string): Promise<void> =>
      Promise.all([
        projectId === undefined ? mcpRuntimeRef.global.applied() : undefined,
        pool.configApplied(projectId),
      ]).then(() => undefined);

    const mcpDeps: EngineMcpDeps = {
      store,
      runtime: mcpRuntimeRef,
      mutationQueue,
      assertOpen,
      isClosed,
      requireProject,
      findProject,
      openProject: (projectId) => pool.openProject(projectId),
      projectView: (projectId) => pool.getOpenMcpView(projectId),
      projectSnapshot: (projectId) => pool.projectSnapshot(projectId),
      configApplied,
    };

    const providerDeps: ProviderDeps = {
      models,
      store: () => store,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.models === undefined
        ? { runtime: () => modelRuntime, modelsFile: () => join(layout.root, MODELS_FILE) }
        : {}),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      credentials: () => {
        if (options.credentials !== undefined) return options.credentials;
        return options.models === undefined ? modelRuntime.credentials : undefined;
      },
    };

    const skillsDeps: SkillsDeps = {
      store,
      ...(options.userHomeDir === undefined ? {} : { userHomeDir: options.userHomeDir }),
      requireProject,
    };

    const providers = createProvidersHandle({
      providerDeps,
      loginSessions,
      mutationQueue,
      assertOpen,
    });

    const settings = createSettingsHandle({
      layout,
      store,
      knobs,
      modelRuntime,
      mutationQueue,
      assertOpen,
      env: options.env,
      configApplied: () => configApplied(),
    });

    const skills = createSkillsHandle({ ...skillsDeps, mutationQueue, assertOpen });

    const mcp = createEngineMcpAccessor(mcpDeps);

    const projects = createProjectsHandle({
      layout,
      store,
      pool,
      mcp: mcpDeps,
      knobs,
      models,
      skills: skillsDeps,
      workspaceIndex,
      assertOpen,
      requireProject,
    });

    return {
      layout,
      store,
      modelRuntime,
      mcpRuntime: mcpRuntimeRef,
      pool,
      workspaceIndex,
      loginSessions,
      networkProxy: proxy,
      mutationQueue,
      knobs,
      models,
      assertOpen,
      providers,
      settings,
      skills,
      mcp,
      projects,
    };
  } catch (error) {
    await mcpRuntime?.close().catch(() => undefined);
    networkProxy?.dispose();
    store.close();
    throw error;
  }
}
