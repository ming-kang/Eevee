import { join } from "node:path";
import type { ProjectConfig } from "@eevee/core";
import {
  McpConnectionPool,
  type McpEnv,
  type McpOAuthCredentialStore,
  type McpScopeContext,
  type McpTransportFactory,
  McpView,
} from "@eevee/mcp";
import { type DataDirLayout, projectPaths } from "./data-dir.ts";
import { globalMcpEntries } from "./mcp-config.ts";
import type { EngineProjectConfigSource } from "./project-config-source.ts";
import type { EngineStore } from "./store.ts";

export type EngineMcpRuntimeOptions = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly env?: McpEnv;
  readonly createTransport?: McpTransportFactory;
};

export type ProjectMcpBinding = {
  readonly view: McpView;
  close(): Promise<void>;
};

export class EngineMcpRuntime {
  readonly global: McpView;
  readonly globalLogPath: string;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly env: McpEnv;
  readonly #layout: DataDirLayout;
  readonly #store: EngineStore;
  readonly #pool: McpConnectionPool;
  readonly #unsubscribe: () => void;

  constructor(options: EngineMcpRuntimeOptions) {
    this.#layout = options.layout;
    this.#store = options.store;
    this.oauthStore = options.oauthStore;
    this.env = options.env ?? process.env;
    this.globalLogPath = join(options.layout.root, "logs", "mcp.log");
    this.#pool = new McpConnectionPool({
      oauthStore: options.oauthStore,
      sharedLogPath: this.globalLogPath,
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
    return { scope: "global", cwd: process.cwd(), env: this.env, logPath: this.globalLogPath };
  }

  projectContext(projectId: string, config: ProjectConfig): McpScopeContext {
    return {
      scope: `project:${projectId}`,
      cwd: config.workspaces[0],
      env: config.env === undefined ? this.env : { ...this.env, ...config.env },
      roots: config.workspaces,
      logPath: join(projectPaths(this.#layout, projectId).logsDir, "mcp.log"),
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

  reconnectCredential(storeKey: string): Promise<void> {
    return this.#pool.reconnectWhere(
      (spec) => spec.transport === "http" && spec.oauthStoreKey === storeKey,
    );
  }

  async close(): Promise<void> {
    this.#unsubscribe();
    await this.global.close();
    await this.#pool.close();
  }

  #applyGlobal(): void {
    try {
      void this.global.apply(globalMcpEntries(this.#store), this.globalContext());
    } catch {}
  }
}
