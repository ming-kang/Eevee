import { join } from "node:path";
import {
  McpConnectionPool,
  type McpEnv,
  type McpOAuthCredentialStore,
  type McpScopeContext,
  type McpServerEntry,
  type McpTransportFactory,
  McpView,
} from "@eevee/mcp";
import type { ProjectSummary } from "@eevee/protocol";
import { type DataDirLayout, projectPaths } from "./data-dir.ts";
import { globalMcpEntries, projectMcpEntries } from "./mcp-config.ts";
import type { EngineStore, StoreChange } from "./store.ts";

export type EngineMcpRuntimeOptions = {
  readonly layout: DataDirLayout;
  readonly store: EngineStore;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly env?: McpEnv;
  readonly createTransport?: McpTransportFactory;
};

export class EngineMcpRuntime {
  readonly global: McpView;
  readonly globalLogPath: string;
  readonly oauthStore: McpOAuthCredentialStore;
  readonly env: McpEnv;
  readonly #layout: DataDirLayout;
  readonly #store: EngineStore;
  readonly #pool: McpConnectionPool;
  readonly #projectViews = new Map<string, McpView>();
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
    this.#unsubscribe = options.store.subscribe((change) => this.#onStoreChange(change));
  }

  projectLogPath(projectId: string): string {
    return join(projectPaths(this.#layout, projectId).logsDir, "mcp.log");
  }

  projectView(projectId: string): McpView | undefined {
    return this.#projectViews.get(projectId);
  }

  openProjectView(projectId: string): McpView {
    const view = new McpView({ pool: this.#pool });
    this.#projectViews.set(projectId, view);
    this.#applyProject(projectId, view);
    return view;
  }

  async closeProjectView(projectId: string, view: McpView): Promise<void> {
    if (this.#projectViews.get(projectId) === view) this.#projectViews.delete(projectId);
    await view.close();
  }

  async ready(projectId?: string): Promise<void> {
    const views =
      projectId === undefined
        ? [this.global, ...this.#projectViews.values()]
        : [this.#projectViews.get(projectId)];
    await Promise.all(views.map((view) => view?.ready()));
  }

  reconnectCredential(storeKey: string): Promise<void> {
    return this.#pool.reconnectWhere(
      (spec) => spec.transport === "http" && spec.oauthStoreKey === storeKey,
    );
  }

  async close(): Promise<void> {
    this.#unsubscribe();
    const views = [this.global, ...this.#projectViews.values()];
    this.#projectViews.clear();
    await Promise.all(views.map((view) => view.close()));
    await this.#pool.close();
  }

  #onStoreChange(change: StoreChange): void {
    if (change.scope === "global") {
      this.#applyGlobal();
      for (const [projectId, view] of this.#projectViews) this.#applyProject(projectId, view);
      return;
    }
    const view = this.#projectViews.get(change.projectId);
    if (view !== undefined) this.#applyProject(change.projectId, view);
  }

  #applyGlobal(): void {
    this.#apply(this.global, globalMcpEntries(this.#store), {
      scope: "global",
      cwd: process.cwd(),
      env: this.env,
      logPath: this.globalLogPath,
    });
  }

  #applyProject(projectId: string, view: McpView): void {
    const project = this.#store.getProject(projectId);
    if (project === undefined) return;
    this.#apply(view, projectMcpEntries(this.#store, projectId), this.#projectContext(project));
  }

  #apply(view: McpView, servers: readonly McpServerEntry[], context: McpScopeContext): void {
    try {
      void view.apply(servers, context);
    } catch {}
  }

  #projectContext(project: ProjectSummary): McpScopeContext {
    return {
      scope: `project:${project.id}`,
      cwd: project.workspaces[0] ?? process.cwd(),
      env: project.env === undefined ? this.env : { ...this.env, ...project.env },
      roots: project.workspaces,
      logPath: this.projectLogPath(project.id),
    };
  }
}
