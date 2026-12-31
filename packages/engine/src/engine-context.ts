import { mkdir, readdir } from "node:fs/promises";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import type { Report } from "@earendil-works/pi-durable";
import { ModelRuntime } from "@eevee/agent/models";
import type { McpTransportFactory } from "@eevee/mcp";
import type { ProjectDetail, ProjectId } from "@eevee/protocol";
import { notify } from "./activity-events.ts";
import { type DataDirLayout, dataDirLayout, resolveDataDir } from "./data-dir.ts";
import {
  createSettingsHandle,
  type EngineDefaults,
  type EngineKnobs,
  engineKnobs,
  readEngineSettings,
  recoverConfigImport,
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
import { type ModelAutoRefresh, startModelAutoRefresh } from "./model-auto-refresh.ts";
import { bindProcessNetworkProxy, type ProcessNetworkProxy } from "./network-proxy.ts";
import { type OpenProjectStorage, ProjectPool } from "./project-pool.ts";
import { LoginSessionManager } from "./provider-login.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";
import { EngineStore } from "./store.ts";
import { WorkspaceFileIndex } from "./workspace-files.ts";

export type EngineOptions = EngineDefaults & {
  readonly dataDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly userHomeDir?: string | null;
  readonly models?: Models | (() => Models);
  readonly credentials?: CredentialStore;
  readonly openProjectStorage?: OpenProjectStorage;
  readonly projectIdleMs?: number;
  readonly createMcpTransport?: McpTransportFactory;
  readonly fetch?: typeof globalThis.fetch;
  readonly autoRefreshModels?: boolean;
  readonly onReport?: (projectId: ProjectId, report: Report) => void;
  readonly onPumpError?: (projectId: ProjectId, error: unknown) => void;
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
  readonly modelAutoRefresh: ModelAutoRefresh | undefined;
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
  ctx.modelAutoRefresh?.stop();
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
  const store = EngineStore.open(layout.engineDb);
  let mcpRuntime: EngineMcpRuntime | undefined;
  let networkProxy: ProcessNetworkProxy | undefined;
  try {
    await mkdir(layout.projectsDir, { recursive: true });
    await recoverConfigImport(store, layout);
    await sweepDeletedProjects(layout, store);
    const directories = new Set(await readdir(layout.projectsDir));
    for (const { id } of store.listProjects()) {
      if (!directories.delete(id)) console.warn(`Missing project directory: ${id}`);
    }
    for (const id of store.unreadableProjects()) directories.delete(id);
    for (const { id } of store.listDeletingProjects()) directories.delete(id);
    for (const name of directories)
      console.warn(`Unrecognized project storage: ${JSON.stringify(name)}`);
    const proxy = bindProcessNetworkProxy(() => readEngineSettings(store).proxy);
    networkProxy = proxy;
    store.subscribe((change) => {
      if (change.scope === "global") proxy.refresh();
    });
    const catalogListeners = new Set<() => void>();
    const publishCatalog = () => notify(catalogListeners, undefined);
    const modelRuntime = await ModelRuntime.open({
      dir: layout.root,
      env: options.env,
      fetch: options.fetch,
      ...(options.models === undefined && { onPublished: publishCatalog }),
    });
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

    const knobs = engineKnobs(store, options);

    const assertOpen = () => {
      if (state.closed) {
        throw new EngineError("engine_closed", "Engine is closing");
      }
    };

    const loginSessions = new LoginSessionManager({ getDeviceId: () => store.getDeviceId() });
    const mutationQueue = new KeyedSerialQueue();
    const workspaceIndex = new WorkspaceFileIndex();

    const requireProject = (projectId: ProjectId): ProjectDetail => {
      assertOpen();
      const project = store.getProject(projectId);
      if (!project) throw new EngineError("project_not_found", `Unknown project ${projectId}`);
      return project;
    };
    const pool = new ProjectPool({
      layout,
      onFileWritten: (path) => workspaceIndex.invalidatePath(path),
      requireProject,
      store,
      mcp: mcpRuntimeRef,
      models,
      subscribeModels: (listener) => {
        catalogListeners.add(listener);
        return () => catalogListeners.delete(listener);
      },
      knobs,
      userHomeDir: options.userHomeDir,
      openProjectStorage: options.openProjectStorage,
      projectIdleMs: options.projectIdleMs,
      onReport: options.onReport,
      onPumpError: options.onPumpError,
    });

    const configApplied = (projectId?: ProjectId): Promise<void> =>
      Promise.all([
        projectId === undefined ? mcpRuntimeRef.global.applied() : undefined,
        pool.configApplied(projectId),
      ]).then(() => undefined);

    const mcpDeps: EngineMcpDeps = {
      store,
      runtime: mcpRuntimeRef,
      mutationQueue,
      assertOpen,
      requireProject,
      withProject: (projectId, run) => pool.withProject(projectId, run),
      projectView: (projectId) => pool.getOpenMcpView(projectId),
      projectSnapshot: (projectId) => pool.projectSnapshot(projectId),
      configApplied,
    };

    const providerDeps: ProviderDeps = {
      models,
      onModelsRefreshed: publishCatalog,
      store: () => store,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.models === undefined ? { runtime: () => modelRuntime } : {}),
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

    const modelAutoRefresh = options.autoRefreshModels
      ? startModelAutoRefresh(providerDeps)
      : undefined;

    const providers = createProvidersHandle({
      providerDeps,
      loginSessions,
      mutationQueue,
      modelAutoRefresh,
      assertOpen,
    });

    const settings = createSettingsHandle({
      layout,
      store,
      modelRuntime,
      mutationQueue,
      assertOpen,
      configApplied,
    });

    const skills = createSkillsHandle({ ...skillsDeps, mutationQueue, assertOpen, configApplied });

    const mcp = createEngineMcpAccessor(mcpDeps);

    const projects = createProjectsHandle({
      layout,
      store,
      pool,
      mutationQueue,
      configApplied,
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
      modelAutoRefresh,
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
