import { join } from "node:path";
import type { ProjectConfig } from "@eevee/core";
import {
  type HttpTransportSpec,
  McpConnectionPool,
  type McpEnv,
  McpOAuth,
  type McpScopeContext,
  type McpTransportFactory,
  McpView,
} from "@eevee/mcp";
import { ENGINE_VERSION } from "./constants.ts";
import { type DataDirLayout, prepareProjectDirectory } from "./data-dir.ts";
import { EngineError } from "./engine-error.ts";
import { globalMcpEntries } from "./mcp-config.ts";
import type { ProxyEnvironment } from "./network-proxy.ts";
import type { EngineProjectConfigSource } from "./project-config-source.ts";
import { LoginSessionManager } from "./provider-login.ts";
import type { EngineStore } from "./store.ts";

export type EngineMcpRuntimeOptions = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly env?: McpEnv;
  readonly networkEnvironment?: () => ProxyEnvironment;
  readonly createTransport?: McpTransportFactory;
};

export type ProjectMcpBinding = {
  readonly view: McpView;
  close(): Promise<void>;
};

export class EngineMcpRuntime {
  readonly global: McpView;
  readonly globalLogPath: string;
  readonly env: McpEnv;
  readonly oauth: McpOAuth;
  readonly loginSessions = new LoginSessionManager();
  readonly #layout: DataDirLayout;
  readonly #store: EngineStore;
  readonly #networkEnvironment: () => ProxyEnvironment;
  readonly #pool: McpConnectionPool;
  readonly #unsubscribe: () => void;

  constructor(options: EngineMcpRuntimeOptions) {
    this.#layout = options.layout;
    this.#store = options.store;
    this.env = options.env ?? process.env;
    this.#networkEnvironment = options.networkEnvironment ?? (() => ({}));
    this.globalLogPath = join(options.layout.root, "logs", "mcp.log");
    this.oauth = new McpOAuth(options.layout.root);
    this.#pool = new McpConnectionPool({
      clientInfo: { name: "eevee", version: ENGINE_VERSION },
      sharedLogPath: this.globalLogPath,
      oauth: this.oauth,
      ...(options.createTransport === undefined
        ? {}
        : { createTransport: options.createTransport }),
    });
    this.global = new McpView({ pool: this.#pool });
    this.#applyGlobal();
    this.#unsubscribe = options.store.subscribe((change) => {
      if (change.scope === "global") this.#applyGlobal();
    });
  }

  globalContext(): McpScopeContext {
    return {
      scope: "global",
      cwd: process.cwd(),
      env: { ...this.env, ...this.#networkEnvironment() },
      logPath: this.globalLogPath,
    };
  }

  projectContext(projectId: string, config: ProjectConfig): McpScopeContext {
    const storageId = this.#store.getProjectStorageId(projectId);
    if (storageId === undefined) {
      throw new EngineError(404, "project_not_found", `Unknown project ${projectId}`);
    }
    const { logsDir } = prepareProjectDirectory(
      this.#layout,
      storageId,
      storageId === projectId ? "legacy" : "open",
    );
    return {
      scope: `project:${projectId}`,
      cwd: config.workspaces[0],
      env: { ...this.env, ...this.#networkEnvironment(), ...config.env },
      roots: config.workspaces,
      logPath: join(logsDir, "mcp.log"),
    };
  }

  bindProject(projectId: string, source: EngineProjectConfigSource): ProjectMcpBinding {
    const view = new McpView({ pool: this.#pool });
    const apply = () => {
      const { config, mcpServers } = source.snapshot();
      void view.apply(mcpServers, this.projectContext(projectId, config));
    };
    apply();
    const unsubscribe = source.subscribe(() => {
      try {
        apply();
      } catch {}
    });
    return {
      view,
      close: async () => {
        unsubscribe();
        await view.close();
      },
    };
  }

  async close(): Promise<void> {
    this.#unsubscribe();
    await this.loginSessions.close();
    await this.global.close();
    await this.#pool.close();
  }

  reconnectOAuth(spec: HttpTransportSpec): Promise<void> {
    return this.#pool.reconnectWhere((candidate) => candidate.key === spec.key);
  }

  #applyGlobal(): void {
    try {
      void this.global.apply(globalMcpEntries(this.#store), this.globalContext());
    } catch {}
  }
}
