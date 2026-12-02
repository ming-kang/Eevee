import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import type { Report } from "@earendil-works/pi-durable";
import {
  createMcpHub,
  type McpHub,
  type McpHubOptions,
  McpOAuthCredentialStore,
  parseMcpConfig,
} from "@eevee/agent";
import { MODELS_FILE, ModelRuntime } from "@eevee/agent/models";
import type { ModelSlots } from "@eevee/core";
import type { ProjectSummary } from "@eevee/protocol";
import { type DataDirLayout, dataDirLayout, resolveDataDir } from "./data-dir.ts";
import {
  createSettingsHandle,
  type EngineKnobs,
  engineKnobs,
  type SettingsHandle,
} from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import { createEngineMcpAccessor, type EngineMcpAccessor } from "./engine-mcp.ts";
import { createProjectsHandle, type ProjectsHandle } from "./engine-projects.ts";
import type { ProviderDeps } from "./engine-providers.ts";
import { createProvidersHandle, type ProvidersHandle } from "./engine-providers-manage.ts";
import { createSkillsHandle, type SkillsDeps, type SkillsHandle } from "./engine-skills.ts";
import { LoginSessionManager } from "./login-sessions.ts";
import { getMcpServersRecord, McpCoordinator } from "./mcp-coordinator.ts";
import { McpOAuthSessionManager } from "./mcp-oauth-sessions.ts";
import { type OpenProjectStorage, ProjectPool } from "./project-pool.ts";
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
  readonly createMcpTransport?: McpHubOptions["createTransport"];
  readonly defaultModelSlots?: ModelSlots;
  readonly maxActiveWorkers?: number;
  readonly backgroundAfterMs?: number;
  readonly routerContextTokens?: number;
  readonly routerMemoryViewRatio?: number;
  readonly workerContextTokens?: number;
  readonly workerKeepRecentRatio?: number;
  readonly idleHibernateMs?: number;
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
  readonly mcpHub: McpHub;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly mcpCoordinator: McpCoordinator;
  readonly pool: ProjectPool;
  readonly workspaceIndex: WorkspaceFileIndex;
  readonly loginSessions: LoginSessionManager;
  readonly mcpOAuthSessions: McpOAuthSessionManager;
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
  await ctx.mcpOAuthSessions.close().catch(() => undefined);
  await ctx.mutationQueue.drainAll().catch(() => undefined);
  await ctx.pool.closeAll();
  await ctx.mcpCoordinator.drainAll().catch(() => undefined);
  await ctx.mcpHub.close().catch(() => undefined);
  ctx.store.close();
}

export async function openEngineContext(
  options: EngineOptions,
  state: EngineLifecycleState,
): Promise<EngineContext> {
  const root = options.dataDir ?? resolveDataDir(options.env);
  const layout = dataDirLayout(root);
  await mkdir(layout.root, { recursive: true });
  await mkdir(layout.projectsDir, { recursive: true });

  const store = EngineStore.open(layout.engineDb);
  let mcpHub: McpHub | undefined;
  try {
    const modelRuntime = await ModelRuntime.open({ dir: layout.root, env: options.env });
    const oauthStore = new McpOAuthCredentialStore(layout.root);
    const mcpLogPath = join(layout.root, "logs", "mcp.log");
    const parsedMcp = parseMcpConfig({ mcpServers: getMcpServersRecord(store) });
    mcpHub = createMcpHub({
      servers: parsedMcp.servers,
      env: options.env,
      oauthStore,
      logPath: mcpLogPath,
      ...(options.createMcpTransport === undefined
        ? {}
        : { createTransport: options.createMcpTransport }),
    });
    mcpHub.startBackground();

    const models = (): Models => {
      const override = options.models;
      if (override !== undefined) {
        return typeof override === "function" ? override() : override;
      }
      return modelRuntime.models();
    };

    const knobs = engineKnobs(store, {
      defaultModelSlots: options.defaultModelSlots,
      maxActiveWorkers: options.maxActiveWorkers,
      backgroundAfterMs: options.backgroundAfterMs,
      routerContextTokens: options.routerContextTokens,
      routerMemoryViewRatio: options.routerMemoryViewRatio,
      workerContextTokens: options.workerContextTokens,
      workerKeepRecentRatio: options.workerKeepRecentRatio,
      idleHibernateMs: options.idleHibernateMs,
    });

    const isClosed = () => state.closed;
    const assertOpen = () => {
      if (state.closed) {
        throw new EngineError(503, "engine_closed", "Engine is closing");
      }
    };

    const loginSessions = new LoginSessionManager();
    const mcpOAuthSessions = new McpOAuthSessionManager();
    const mutationQueue = new KeyedSerialQueue();
    const workspaceIndex = new WorkspaceFileIndex();

    let poolRef: ProjectPool | undefined;
    const requireProject = (projectId: string): ProjectSummary => {
      if (poolRef?.isDeleting(projectId)) {
        throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
      }
      const project = store.getProject(projectId);
      if (project === undefined) {
        throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
      }
      return project;
    };

    const mcpCoordinator = new McpCoordinator({
      layout,
      store,
      mcpHub,
      oauthStore,
      oauthSessions: mcpOAuthSessions,
      globalLogPath: mcpLogPath,
      env: options.env,
      createMcpTransport: options.createMcpTransport,
      isClosed,
      assertOpen,
      requireProject,
    });

    const pool = new ProjectPool({
      layout,
      store,
      mcp: mcpCoordinator,
      models,
      knobs,
      userHomeDir: options.userHomeDir,
      openProjectStorage: options.openProjectStorage,
      onReport: options.onReport,
      onPumpError: options.onPumpError,
    });
    poolRef = pool;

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
      modelRuntime,
      mcp: mcpCoordinator,
      mutationQueue,
      assertOpen,
      env: options.env,
      applySettings: () => pool.applySettingsLive(),
    });

    const skills = createSkillsHandle({ ...skillsDeps, mutationQueue, assertOpen });

    const mcp = createEngineMcpAccessor({
      mcp: mcpCoordinator,
      mutationQueue,
    });

    const projects = createProjectsHandle({
      layout,
      store,
      pool,
      mcp: mcpCoordinator,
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
      mcpHub,
      oauthStore,
      mcpCoordinator,
      pool,
      workspaceIndex,
      loginSessions,
      mcpOAuthSessions,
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
    await mcpHub?.close().catch(() => undefined);
    store.close();
    throw error;
  }
}
