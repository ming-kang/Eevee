import {
  type CallToolResult,
  LATEST_PROTOCOL_VERSION,
  type ListResourcesResult,
  type ListResourceTemplatesResult,
  type Tool as McpTool,
  type McpTransport,
  PipeTransport,
  type ReadResourceResult,
} from "@earendil-works/pi-mcp";
import {
  McpConnectionPool,
  type McpEnv,
  type McpScopeContext,
  type McpServerEntry,
  McpView,
  type TransportSpec,
} from "../src/index.ts";
import type { McpConnectionPoolOptions } from "../src/pool.ts";

export type FakeCallHandler = (
  name: string,
  args: Record<string, unknown>,
) => CallToolResult | Promise<CallToolResult>;

export type FakeRequestHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

type Link = {
  readonly cwd: string;
  readonly onStdout: (bytes: Uint8Array) => void;
  readonly finish: () => void;
  buffer: string;
  closed: boolean;
  nextId: number;
  readonly pending: Map<
    string | number,
    { resolve: (value: never) => void; reject: (e: Error) => void }
  >;
};

const recordOf = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const TEST_CLIENT_INFO = { name: "test", version: "0.0.0" } as const;

export function fakeTool(
  name: string,
  description = name,
  options: {
    inputSchema?: Record<string, unknown>;
    outputSchema?: Record<string, unknown>;
    readOnly?: boolean;
    title?: string;
  } = {},
): McpTool {
  return {
    name,
    description,
    inputSchema: options.inputSchema ?? { type: "object", properties: {} },
    ...(options.outputSchema === undefined ? {} : { outputSchema: options.outputSchema }),
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.readOnly === undefined ? {} : { annotations: { readOnlyHint: options.readOnly } }),
  };
}

export class FakeMcpServer {
  tools: McpTool[];
  instructions?: string;
  prompts: Record<string, unknown>[] = [];
  failInitialize = false;
  hangInitialize = false;
  failToolsList = false;
  advertiseResources = false;
  callHandler: FakeCallHandler | undefined;
  resourcesPages: Record<string, ListResourcesResult> = { "": { resources: [] } };
  templatesPages: Record<string, ListResourceTemplatesResult> = { "": { resourceTemplates: [] } };
  readonly readHandlers = new Map<string, () => ReadResourceResult>();
  readonly handlers = new Map<string, FakeRequestHandler>();
  rootsChangedCount = 0;
  closeCount = 0;
  lastInitializeCapabilities: unknown;
  closeDelay: Promise<void> | undefined;
  onCloseStart: (() => void) | undefined;
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  readonly openedCwds: string[] = [];
  readonly #links = new Set<Link>();
  #heldInitializes: (() => void)[] | undefined;
  readonly #encoder = new TextEncoder();
  readonly #decoder = new TextDecoder();

  constructor(
    tools: McpTool[] = [],
    options: {
      instructions?: string;
      advertiseResources?: boolean;
      prompts?: readonly Record<string, unknown>[];
    } = {},
  ) {
    this.tools = [...tools];
    this.instructions = options.instructions;
    this.advertiseResources = options.advertiseResources ?? false;
    this.prompts = [...(options.prompts ?? [])];
  }

  get openCount(): number {
    return this.openedCwds.length;
  }

  get liveCount(): number {
    return this.#links.size;
  }

  holdInitialize(): () => void {
    const held: (() => void)[] = [];
    this.#heldInitializes = held;
    return () => {
      this.#heldInitializes = undefined;
      for (const reply of held.splice(0)) reply();
    };
  }

  createTransport(cwd = ""): McpTransport {
    const inner = new PipeTransport({
      closeTimeoutMs: 20,
      open: async (handlers) => {
        let finish = () => {};
        const exited = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const link: Link = {
          cwd,
          onStdout: handlers.onStdout,
          finish,
          buffer: "",
          closed: false,
          nextId: 10_000,
          pending: new Map(),
        };
        this.openedCwds.push(cwd);
        this.#links.add(link);
        const close = () => this.#finish(link);
        return {
          write: (data) => this.#receive(link, data),
          closeStdin: close,
          close,
          exited,
        };
      },
    });
    if (this.closeDelay === undefined && this.onCloseStart === undefined) return inner;
    return {
      start: () => inner.start(),
      send: (message) => inner.send(message),
      onMessage: (listener) => inner.onMessage(listener),
      onError: (listener) => inner.onError(listener),
      onClose: (listener) => inner.onClose(listener),
      close: async () => {
        this.onCloseStart?.();
        if (this.closeDelay !== undefined) await this.closeDelay;
        await inner.close();
      },
    };
  }

  pushToolsChanged(): void {
    this.#broadcast({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }

  drop(): void {
    for (const link of [...this.#links]) this.#finish(link);
  }

  async requestRoots(): Promise<{ roots: { uri: string; name?: string }[] }> {
    const link = [...this.#links].at(-1);
    if (link === undefined || link.closed) throw new Error("Not connected");
    const id = link.nextId++;
    const result = new Promise<unknown>((resolve, reject) => {
      link.pending.set(id, { resolve: resolve as (value: never) => void, reject });
    });
    this.#send(link, { jsonrpc: "2.0", id, method: "roots/list" });
    return (await result) as { roots: { uri: string; name?: string }[] };
  }

  #broadcast(message: Record<string, unknown>): void {
    for (const link of this.#links) this.#send(link, message);
  }

  #finish(link: Link): void {
    if (link.closed) return;
    link.closed = true;
    this.closeCount += 1;
    this.#links.delete(link);
    for (const pending of link.pending.values()) pending.reject(new Error("closed"));
    link.pending.clear();
    queueMicrotask(link.finish);
  }

  #receive(link: Link, data: string | Uint8Array): void {
    if (link.closed) return;
    link.buffer += typeof data === "string" ? data : this.#decoder.decode(data, { stream: true });
    for (;;) {
      const newline = link.buffer.indexOf("\n");
      if (newline < 0) return;
      const raw = link.buffer.slice(0, newline).trim();
      link.buffer = link.buffer.slice(newline + 1);
      if (raw) void this.#handle(link, JSON.parse(raw) as Record<string, unknown>);
    }
  }

  async #handle(link: Link, message: Record<string, unknown>): Promise<void> {
    if (!("method" in message)) {
      const id = message.id;
      if ((typeof id === "string" || typeof id === "number") && link.pending.has(id)) {
        const pending = link.pending.get(id);
        link.pending.delete(id);
        if ("error" in message) pending?.reject(new Error(JSON.stringify(message.error)));
        else pending?.resolve(message.result as never);
      }
      return;
    }
    if (!("id" in message)) {
      if (message.method === "notifications/roots/list_changed") this.rootsChangedCount += 1;
      return;
    }
    const id = message.id;
    const method = String(message.method);
    const params = recordOf(message.params);
    const reply = (result: unknown) => this.#send(link, { jsonrpc: "2.0", id, result });
    const fail = (code: number, text: string) =>
      this.#send(link, { jsonrpc: "2.0", id, error: { code, message: text } });
    try {
      switch (method) {
        case "initialize": {
          this.lastInitializeCapabilities = params.capabilities;
          if (this.hangInitialize) return;
          if (this.failInitialize) {
            fail(-32000, "initialize failed");
            return;
          }
          const initialize = () =>
            reply({
              protocolVersion: LATEST_PROTOCOL_VERSION,
              capabilities: {
                tools: { listChanged: true },
                logging: {},
                ...(this.advertiseResources ? { resources: {} } : {}),
                ...(this.prompts.length > 0 ? { prompts: {} } : {}),
              },
              serverInfo: { name: "fake", version: "1.0.0" },
              ...(this.instructions === undefined ? {} : { instructions: this.instructions }),
            });
          if (this.#heldInitializes === undefined) initialize();
          else this.#heldInitializes.push(initialize);
          return;
        }
        case "tools/list":
          if (this.failToolsList) fail(-32000, "tools/list temporarily broken");
          else reply({ tools: this.tools });
          return;
        case "tools/call": {
          const name = typeof params.name === "string" ? params.name : "";
          const args = recordOf(params.arguments);
          this.calls.push({ name, args });
          if (this.callHandler !== undefined) reply(await this.callHandler(name, args));
          else
            reply({
              content: [
                {
                  type: "text",
                  text: link.cwd === "" ? `called:${name}` : `called from ${link.cwd}`,
                },
              ],
            });
          return;
        }
        case "resources/list": {
          const cursor = typeof params.cursor === "string" ? params.cursor : "";
          reply(this.resourcesPages[cursor] ?? { resources: [] });
          return;
        }
        case "resources/templates/list": {
          const cursor = typeof params.cursor === "string" ? params.cursor : "";
          reply(this.templatesPages[cursor] ?? { resourceTemplates: [] });
          return;
        }
        case "resources/read": {
          const uri = typeof params.uri === "string" ? params.uri : "";
          const handler = this.readHandlers.get(uri);
          if (handler === undefined) fail(-32002, `Not found: ${uri}`);
          else reply(handler());
          return;
        }
        case "prompts/list":
          reply({ prompts: this.prompts });
          return;
        default: {
          const handler = this.handlers.get(method);
          if (handler !== undefined) reply(await handler(params));
          else fail(-32601, `Method not found: ${method}`);
        }
      }
    } catch (error) {
      fail(-32000, error instanceof Error ? error.message : String(error));
    }
  }

  #send(link: Link, message: Record<string, unknown>): void {
    if (!link.closed) link.onStdout(this.#encoder.encode(`${JSON.stringify(message)}\n`));
  }
}

export function fakeTransports(servers: Readonly<Record<string, FakeMcpServer>>) {
  return (spec: TransportSpec): McpTransport => {
    const server = servers[spec.entry.name];
    if (server === undefined) throw new Error(`No fake server for ${spec.entry.name}`);
    return server.createTransport(spec.transport === "stdio" ? spec.cwd : "");
  };
}

export function scope(name: string, overrides: Partial<McpScopeContext> = {}): McpScopeContext {
  return { scope: name, cwd: process.cwd(), env: {}, ...overrides };
}

export const LOCAL_SCOPE: McpScopeContext = {
  scope: "local",
  cwd: process.cwd(),
  env: process.env,
};

export type CreateMcpViewOptions = Omit<McpConnectionPoolOptions, "clientInfo"> & {
  readonly servers?: readonly McpServerEntry[];
  readonly scope?: string;
  readonly cwd?: string;
  readonly env?: McpEnv;
  readonly roots?: readonly string[];
  readonly logPath?: string;
  readonly saveOutput?: import("@earendil-works/pi-mcp").McpOutputSaver;
};

class TestMcpView extends McpView {
  readonly #pool: McpConnectionPool;

  constructor(pool: McpConnectionPool, saveOutput: CreateMcpViewOptions["saveOutput"]) {
    super({ pool, ...(saveOutput === undefined ? {} : { saveOutput }) });
    this.#pool = pool;
  }

  override async close(): Promise<void> {
    await super.close();
    await this.#pool.close();
  }
}

export function createMcpView(options: CreateMcpViewOptions = {}): McpView {
  const pool = new McpConnectionPool({
    ...options,
    clientInfo: TEST_CLIENT_INFO,
    ...(options.logPath === undefined ? {} : { sharedLogPath: options.logPath }),
  });
  const view = new TestMcpView(pool, options.saveOutput);
  void view.apply(options.servers ?? [], {
    scope: options.scope ?? "local",
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    ...(options.logPath === undefined ? {} : { logPath: options.logPath }),
  });
  return view;
}

export function createFakeView(
  servers: Readonly<Record<string, FakeMcpServer>>,
  entries: readonly McpServerEntry[],
  options: Omit<CreateMcpViewOptions, "servers" | "createTransport"> = {},
): McpView {
  return createMcpView({
    ...options,
    servers: entries,
    createTransport: ({ entry }) => {
      const server = servers[entry.name];
      if (server === undefined) throw new Error(`No fake server for ${entry.name}`);
      return server.createTransport();
    },
  });
}
