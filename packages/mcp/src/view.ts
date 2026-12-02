import type { Extension, Registry } from "@earendil-works/pi-durable";
import {
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  type McpClient,
  type McpOutputSaver,
  type McpRequestOptions,
  type Tool as McpTool,
  mcpNamespace,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplate,
} from "@earendil-works/pi-mcp";
import type { OAuthChallenge } from "@earendil-works/pi-mcp/oauth";
import { deepEqualJson } from "@eevee/protocol";
import { assertUniqueMcpNamespaces, type McpServerEntry, resolveMcpServerRoles } from "./config.ts";
import type { McpServerConnection } from "./connection.ts";
import {
  createMcpExtension,
  createMcpServerExtensionEntry,
  MCP_EXTENSION,
  McpRegistryBindings,
  type McpServerExtensionEntry,
  type McpServerExtensionSource,
  mcpServerExtensionName,
} from "./extension.ts";
import { McpConnectionPool, type McpConnectionPoolOptions, type McpLease } from "./pool.ts";
import type { McpResourceHost, McpResourceServerInfo } from "./resources.ts";
import { buildMcpServerSnapshot, type McpServerSnapshot } from "./snapshot.ts";
import { createDefaultOutputSaver } from "./transport.ts";
import { type McpEnv, type McpScopeContext, resolveTransportSpec } from "./transport-spec.ts";

export type McpRole = "router" | "worker";

export type McpViewOptions = {
  readonly pool: McpConnectionPool;
  readonly saveOutput?: McpOutputSaver;
  readonly ownsPool?: boolean;
};

type ServerBinding = {
  readonly entry: McpServerEntry;
  readonly lease: McpLease | undefined;
};

type CachedServerExtension = {
  readonly config: McpServerEntry["config"];
  readonly tools: readonly McpTool[];
  readonly instructions: string | undefined;
  readonly entry: McpServerExtensionEntry;
};

function serverTimeoutMs(entry: McpServerEntry, defaultTimeoutMs: number): number {
  return entry.config.timeout === undefined ? defaultTimeoutMs : entry.config.timeout * 1000;
}

export class McpView implements McpResourceHost {
  readonly #pool: McpConnectionPool;
  readonly #ownsPool: boolean;
  readonly #saveOutput: McpOutputSaver;
  readonly #listeners = new Set<() => void>();
  readonly #registryBindings = new McpRegistryBindings();
  readonly #extensionCache = new WeakMap<McpServerConnection, CachedServerExtension>();
  #bindings = new Map<string, ServerBinding>();
  #context: McpScopeContext | undefined;
  #mcpExtension:
    | { readonly hasResourceServers: boolean; readonly extension: Extension }
    | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(options: McpViewOptions) {
    this.#pool = options.pool;
    this.#ownsPool = options.ownsPool ?? false;
    this.#saveOutput = options.saveOutput ?? createDefaultOutputSaver();
  }

  apply(servers: readonly McpServerEntry[], context: McpScopeContext): Promise<void> {
    this.#assertOpen();
    const entries = assertUniqueMcpNamespaces(servers);
    const previous = this.#bindings;
    const next = new Map<string, ServerBinding>();
    for (const entry of entries) {
      if (entry.config.enabled === false) {
        next.set(entry.name, { entry, lease: undefined });
        continue;
      }
      const spec = resolveTransportSpec(entry, context);
      const prior = previous.get(entry.name)?.lease;
      if (prior?.key === spec.key) {
        if (spec.transport === "stdio") {
          void prior.connection.updateRoots(spec.roots).catch(() => undefined);
        }
        next.set(entry.name, { entry, lease: prior });
        continue;
      }
      next.set(entry.name, { entry, lease: this.#pool.acquire(spec, () => this.#notify()) });
    }
    this.#bindings = next;
    this.#context = context;
    for (const [name, binding] of previous) {
      if (binding.lease !== undefined && binding.lease !== next.get(name)?.lease) {
        binding.lease.release();
      }
    }
    this.#notify();
    return this.ready();
  }

  async ready(): Promise<void> {
    await Promise.allSettled(this.#connections().map((connection) => connection.connect(false)));
  }

  status(): McpServerSnapshot[] {
    return [...this.#bindings.values()].map((binding) =>
      buildMcpServerSnapshot(
        binding.entry,
        binding.lease?.connection,
        this.logs(binding.entry.name),
      ),
    );
  }

  has(serverName: string): boolean {
    return this.#bindings.has(serverName);
  }

  async reconnect(serverName?: string): Promise<McpServerSnapshot[]> {
    this.#assertOpen();
    if (serverName !== undefined) {
      await this.#requireConnection(serverName).reconnect();
      return this.status();
    }
    await Promise.allSettled(this.#connections().map((connection) => connection.reconnect()));
    return this.status();
  }

  logs(serverName: string): readonly string[] {
    const connection = this.#bindings.get(serverName)?.lease?.connection;
    const log = connection?.log ?? this.#pool.log(this.#context?.logPath);
    return log.getServerLogs(serverName);
  }

  logPath(serverName: string): string | undefined {
    const spec = this.#bindings.get(serverName)?.lease?.connection.spec;
    if (spec === undefined) return this.#context?.logPath ?? this.#pool.sharedLogPath;
    return spec.transport === "stdio"
      ? (spec.logPath ?? this.#pool.sharedLogPath)
      : this.#pool.sharedLogPath;
  }

  authChallenge(serverName: string): OAuthChallenge | undefined {
    return this.#bindings.get(serverName)?.lease?.connection.authChallenge;
  }

  async ensureServerReady(
    serverName: string,
    timeoutMs: number = this.#pool.readyTimeoutMs,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#requireConnection(serverName).ensureReady(timeoutMs, signal);
  }

  listResourceServers(): readonly McpResourceServerInfo[] {
    return [...this.#bindings.values()].flatMap(({ entry, lease }) =>
      lease === undefined
        ? []
        : [
            {
              name: entry.name,
              namespace: mcpNamespace(entry.name),
              extensionName: mcpServerExtensionName(entry.name),
              hasResources: lease.connection.hasResources,
              status: lease.connection.status,
            },
          ],
    );
  }

  listResources(server: string, options: McpRequestOptions = {}): Promise<Resource[]> {
    return this.#resourceRead(server, options, (client, reqOptions) =>
      client.listResources(reqOptions),
    );
  }

  listResourcesPage(
    server: string,
    cursor?: string,
    options: McpRequestOptions = {},
  ): Promise<ListResourcesResult> {
    return this.#resourceRead(server, options, (client, reqOptions) =>
      client.listResourcesPage(cursor, reqOptions),
    );
  }

  listResourceTemplates(
    server: string,
    options: McpRequestOptions = {},
  ): Promise<ResourceTemplate[]> {
    return this.#resourceRead(server, options, (client, reqOptions) =>
      client.listResourceTemplates(reqOptions),
    );
  }

  listResourceTemplatesPage(
    server: string,
    cursor?: string,
    options: McpRequestOptions = {},
  ): Promise<ListResourceTemplatesResult> {
    return this.#resourceRead(server, options, (client, reqOptions) =>
      client.listResourceTemplatesPage(cursor, reqOptions),
    );
  }

  readResource(
    server: string,
    uri: string,
    options: McpRequestOptions = {},
  ): Promise<ReadResourceResult> {
    return this.#resourceRead(server, options, (client, reqOptions) =>
      client.readResource(uri, reqOptions),
    );
  }

  extension(): Extension {
    const hasResourceServers = this.#connections().some((connection) => connection.hasResources);
    if (this.#mcpExtension?.hasResourceServers === hasResourceServers) {
      return this.#mcpExtension.extension;
    }
    const extension = createMcpExtension({
      getConnections: () => this.#sources(),
      host: this,
      saveOutput: this.#saveOutput,
      timeoutMs: this.#pool.defaultTimeoutMs,
      hasResourceServers,
    });
    this.#mcpExtension = { hasResourceServers, extension };
    return extension;
  }

  serverExtensions(): Extension[] {
    return [...this.#bindings.values()].flatMap((binding) => {
      const entry = this.#serverExtension(binding);
      return entry === undefined ? [] : [entry.extension];
    });
  }

  extensions(): Extension[] {
    return [this.extension(), ...this.serverExtensions()];
  }

  extensionNamesFor(role: McpRole): readonly string[] {
    const servers = [...this.#bindings.values()]
      .filter(
        (binding) =>
          binding.lease !== undefined && resolveMcpServerRoles(binding.entry.config)[role],
      )
      .map((binding) => mcpServerExtensionName(binding.entry.name));
    return [MCP_EXTENSION, ...servers];
  }

  bindRegistry(registry: Registry): () => void {
    return this.#registryBindings.bind(registry, () => this.extensions());
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      const bindings = [...this.#bindings.values()];
      this.#bindings = new Map();
      for (const binding of bindings) binding.lease?.release();
      this.#notify();
      this.#listeners.clear();
      if (this.#ownsPool) await this.#pool.close();
    })();
    return this.#closePromise;
  }

  #assertOpen(): void {
    if (this.#closePromise !== undefined) throw new Error("MCP view is closed");
  }

  #connections(): McpServerConnection[] {
    return [...this.#bindings.values()].flatMap((binding) =>
      binding.lease === undefined ? [] : [binding.lease.connection],
    );
  }

  #requireConnection(serverName: string): McpServerConnection {
    const binding = this.#bindings.get(serverName);
    if (binding === undefined) throw new Error(`Unknown MCP server "${serverName}"`);
    if (binding.lease === undefined) throw new Error(`MCP server "${serverName}" is disabled`);
    return binding.lease.connection;
  }

  #resourceRead<T>(
    server: string,
    options: McpRequestOptions,
    read: (client: McpClient, reqOptions: McpRequestOptions) => Promise<T>,
  ): Promise<T> {
    const connection = this.#requireConnection(server);
    const entry = this.#bindings.get(server)?.entry;
    const timeoutMs =
      options.timeoutMs ??
      (entry === undefined ? undefined : serverTimeoutMs(entry, this.#pool.defaultTimeoutMs));
    return connection.runResourceRead(
      timeoutMs === undefined ? options : { ...options, timeoutMs },
      read,
    );
  }

  #sources(): McpServerExtensionSource[] {
    return [...this.#bindings.values()].map((binding) => this.#source(binding));
  }

  #source({ entry, lease }: ServerBinding): McpServerExtensionSource {
    const connection = lease?.connection;
    const timeoutMs = serverTimeoutMs(entry, this.#pool.defaultTimeoutMs);
    return {
      name: entry.name,
      configEntry: entry,
      enabled: connection !== undefined,
      status: connection?.status ?? "disabled",
      error: connection?.error,
      instructions: connection?.instructions,
      tools: connection?.tools ?? [],
      hasResources: connection?.hasResources ?? false,
      timeoutMs: () => timeoutMs,
      callTool: (tool, args, options) => {
        if (connection === undefined) {
          return Promise.reject(new Error(`MCP server "${entry.name}" is disabled`));
        }
        return connection.callTool(tool, args, { timeoutMs, ...options });
      },
    };
  }

  #serverExtension(binding: ServerBinding): McpServerExtensionEntry | undefined {
    const connection = binding.lease?.connection;
    if (connection === undefined) return undefined;
    const { tools, instructions } = connection;
    const cached = this.#extensionCache.get(connection);
    if (
      cached !== undefined &&
      deepEqualJson(cached.config, binding.entry.config) &&
      (cached.tools === tools || (cached.tools.length === 0 && tools.length === 0)) &&
      cached.instructions === instructions
    ) {
      return cached.entry;
    }
    const entry = createMcpServerExtensionEntry({
      connection: this.#source(binding),
      saveOutput: this.#saveOutput,
    });
    this.#extensionCache.set(connection, {
      config: binding.entry.config,
      tools,
      instructions,
      entry,
    });
    return entry;
  }

  #notify(): void {
    this.#registryBindings.publishAll(() => this.extensions());
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {}
    }
  }
}

export type CreateMcpViewOptions = McpConnectionPoolOptions & {
  readonly servers?: readonly McpServerEntry[];
  readonly scope?: string;
  readonly cwd?: string;
  readonly env?: McpEnv;
  readonly roots?: readonly string[];
  readonly logPath?: string;
  readonly saveOutput?: McpOutputSaver;
};

export function createMcpView(options: CreateMcpViewOptions = {}): McpView {
  const pool = new McpConnectionPool({
    ...options,
    ...(options.logPath === undefined ? {} : { sharedLogPath: options.logPath }),
  });
  const view = new McpView({
    pool,
    ownsPool: true,
    ...(options.saveOutput === undefined ? {} : { saveOutput: options.saveOutput }),
  });
  void view.apply(options.servers ?? [], {
    scope: options.scope ?? "local",
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    ...(options.logPath === undefined ? {} : { logPath: options.logPath }),
  });
  return view;
}
