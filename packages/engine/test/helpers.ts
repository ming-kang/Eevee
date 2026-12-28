import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxProvider,
  type Message,
  type Models,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  LATEST_PROTOCOL_VERSION,
  type Tool as McpTool,
  type McpTransport,
  PipeTransport,
} from "@earendil-works/pi-mcp";
import type { ProjectHandle } from "@eevee/core";
import type {
  ModelChoice,
  SendTicketResponse,
  Ticket,
  TicketId,
  TicketMutationRequest,
  TicketTextEditRequest,
  WorkerId,
  WorkerTarget,
  Workspace,
} from "@eevee/protocol";
import { ProjectId } from "@eevee/protocol";
import { createEeveeClient, EeveeApiError, type EeveeClient } from "@eevee/protocol/client";
import { dataDirLayout } from "../src/data-dir.ts";
import type { Engine } from "../src/engine.ts";
import { KV_SETTINGS, readEngineSettings } from "../src/engine-config.ts";
import { startForegroundEngine } from "../src/index.ts";
import type { ForegroundEngineHandle, StartForegroundEngineOptions } from "../src/server.ts";
import { EngineStore } from "../src/store.ts";

export function roots(...paths: string[]): Workspace[] {
  return paths.map((path, i) => ({ key: `ws-${i + 1}`, path, binding: 1 }));
}

export const MODEL_ID = "faux-1";
export const TEST_PROJECT_ID = ProjectId.parse("p-00000000-0000-4000-8000-000000000001");

export function apiError(status: number, code?: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof EeveeApiError &&
    error.status === status &&
    (code === undefined || error.error.code === code);
}

export type RouterWorkFixture = Disposable & {
  readonly handle: ProjectHandle;
  create(input: { readonly content: string }): Promise<Ticket>;
  open(ticketId: TicketId): Promise<Ticket>;
  edit(ticketId: TicketId, input: TicketTextEditRequest): Promise<Ticket>;
  close(ticketId: TicketId): Promise<Ticket>;
  closeWorker(workerId: WorkerId): Promise<Ticket>;
  send(ticketId: TicketId, target: WorkerTarget, content: string): Promise<SendTicketResponse>;
};

let nextRouterTaskId = 1_000_000;

export async function createRouterWork(
  engine: Pick<Engine, "acquireProject">,
  projectId: ProjectId,
): Promise<RouterWorkFixture> {
  const { handle, release } = await engine.acquireProject(projectId);
  return {
    handle,
    [Symbol.dispose]: release,
    create: (input) => handle.router.work.create(input),
    open: async (ticketId) => {
      const { revision } = await handle.tickets.get(ticketId);
      await handle.router.work.mutate({ action: "open", ticketId, revision }, nextRouterTaskId++);
      return handle.tickets.get(ticketId);
    },
    edit: (ticketId, input) => handle.router.work.edit(ticketId, input),
    close: async (ticketId) => {
      const { revision } = await handle.tickets.get(ticketId);
      await handle.router.work.mutate({ action: "close", ticketId, revision }, nextRouterTaskId++);
      return handle.tickets.get(ticketId);
    },
    closeWorker: (workerId) =>
      handle.router.work.closeWorker(workerId, "router").then((result) => result.ticket),
    send: (ticketId, target, content) =>
      handle.router.work.send(ticketId, target, content, nextRouterTaskId++),
  };
}

export function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

export function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

export async function waitFor(
  check: () => Promise<boolean> | boolean,
  description = "condition",
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function withTempDir(
  fn: (dir: string) => Promise<void>,
  prefix = "eevee-engine-test-",
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export function interruptEngine(home: string, input: string): void {
  const child = spawnSync(
    process.execPath,
    ["--conditions=eevee-source", "--input-type=module", "-"],
    {
      env: { ...process.env, EEVEE_HOME: home },
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      input,
    },
  );
  assert.equal(child.status, 42, child.error?.message ?? child.stderr);
}

export function mcpTool(name: string, description: string): McpTool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
  };
}

type FakeLink = {
  readonly onStdout: (bytes: Uint8Array) => void;
  readonly finish: () => void;
  readonly exited: Promise<void>;
  buffer: string;
  closed: boolean;
  nextReqId: number;
  readonly pendingRequests: Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >;
};

export class FakeMcpServer {
  tools: McpTool[];
  failInitialize = false;
  hangInitialize = false;
  initializeDelayMs = 0;
  openDelayMs = 0;
  openCount = 0;
  closeCount = 0;
  rootsChangedCount = 0;
  clientInfo: unknown;
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private link?: FakeLink;

  constructor(tools: McpTool[] = []) {
    this.tools = [...tools];
  }

  createTransport(): McpTransport {
    return new PipeTransport({
      closeTimeoutMs: 20,
      open: async (handlers) => {
        if (this.openDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.openDelayMs));
        }
        this.openCount += 1;
        let finish = () => {};
        const exited = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const link: FakeLink = {
          onStdout: handlers.onStdout,
          finish,
          exited,
          buffer: "",
          closed: false,
          nextReqId: 100,
          pendingRequests: new Map(),
        };
        this.link = link;
        const close = () => {
          if (link.closed) return;
          link.closed = true;
          this.closeCount += 1;
          for (const pending of link.pendingRequests.values()) pending.reject(new Error("closed"));
          link.pendingRequests.clear();
          if (this.link === link) this.link = undefined;
          queueMicrotask(link.finish);
        };
        return {
          write: (data) => {
            if (link.closed) return;
            link.buffer +=
              typeof data === "string" ? data : this.decoder.decode(data, { stream: true });
            for (;;) {
              const newline = link.buffer.indexOf("\n");
              if (newline < 0) return;
              const line = link.buffer.slice(0, newline).trim();
              link.buffer = link.buffer.slice(newline + 1);
              if (line !== "")
                this.handleMessage(link, JSON.parse(line) as Record<string, unknown>);
            }
          },
          closeStdin: close,
          close,
          exited,
        };
      },
    });
  }

  pushLog(level: string, logger: string, data: unknown): void {
    if (this.link && !this.link.closed) {
      this.send(this.link, {
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level, logger, data },
      });
    }
  }

  async requestRoots(): Promise<{ roots: { uri: string; name?: string }[] }> {
    const link = this.link;
    if (!link || link.closed) throw new Error("Not connected");
    const id = link.nextReqId++;
    return new Promise((resolve, reject) => {
      link.pendingRequests.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
      });
      this.send(link, { jsonrpc: "2.0", id, method: "roots/list" });
    });
  }

  private send(link: FakeLink, message: Record<string, unknown>): void {
    if (!link.closed) link.onStdout(this.encoder.encode(`${JSON.stringify(message)}\n`));
  }

  private handleMessage(link: FakeLink, message: Record<string, unknown>): void {
    if (!("method" in message) && "id" in message && typeof message.id === "number") {
      const pending = link.pendingRequests.get(message.id);
      if (pending) {
        link.pendingRequests.delete(message.id);
        if ("error" in message) pending.reject(new Error(JSON.stringify(message.error)));
        else pending.resolve(message.result);
      }
      return;
    }
    if (!("id" in message)) {
      if (message.method === "notifications/roots/list_changed") this.rootsChangedCount += 1;
      return;
    }
    const id = message.id;
    const method = message.method;
    if (method === "initialize") {
      this.clientInfo = (message.params as { clientInfo?: unknown } | undefined)?.clientInfo;
      if (this.hangInitialize) return;
      if (this.failInitialize) {
        this.send(link, {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "initialize failed" },
        });
        return;
      }
      const reply = () =>
        this.send(link, {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: true }, logging: {} },
            serverInfo: { name: "fake-mcp", version: "1.0.0" },
          },
        });
      if (this.initializeDelayMs > 0) setTimeout(reply, this.initializeDelayMs);
      else reply();
      return;
    }
    if (method === "tools/list") {
      this.send(link, { jsonrpc: "2.0", id, result: { tools: this.tools } });
      return;
    }
    if (method === "tools/call") {
      const params = (message.params ?? {}) as {
        name?: string;
        arguments?: Record<string, unknown>;
      };
      const name = params.name ?? "";
      const args = params.arguments ?? {};
      this.calls.push({ name, args });
      this.send(link, {
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: `mcp:${name}:${JSON.stringify(args)}` }] },
      });
      return;
    }
    this.send(link, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unknown method: ${String(method)}` },
    });
  }
}

export type TestEngineOptions = Omit<
  StartForegroundEngineOptions,
  "dataDir" | "port" | "models" | "defaultModelSlots"
> & {
  readonly dir?: string;
  readonly dataDir?: string;
  readonly models?: Models;
  readonly faux?: ReturnType<typeof fauxProvider> | boolean;
  readonly modelIds?: readonly string[];
  readonly responseFactory?: FauxResponseFactory;
  readonly defaultModelSlots?: StartForegroundEngineOptions["defaultModelSlots"];
};

export type TestEngineContext = {
  readonly foreground: ForegroundEngineHandle;
  readonly engine: ForegroundEngineHandle["engine"];
  readonly client: EeveeClient;
  readonly url: string;
  readonly dir: string;
  readonly home: string;
  readonly faux: ReturnType<typeof fauxProvider> | undefined;
  readonly models: Models | undefined;
  close(): Promise<void>;
};

export function seedWorkerProfile(home: string, model: ModelChoice) {
  const store = EngineStore.open(dataDirLayout(home).engineDb);
  try {
    const settings = readEngineSettings(store);
    if (settings.models?.workers?.Balanced !== undefined) return;
    store.setKv(KV_SETTINGS, {
      ...settings,
      models: {
        ...settings.models,
        workers: { ...settings.models?.workers, Balanced: model },
      },
    });
  } finally {
    store.close();
  }
}

export async function startTestEngine(options: TestEngineOptions = {}): Promise<TestEngineContext> {
  const callerDir = options.dir !== undefined;
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), "eevee-engine-test-")));
  const home = options.dataDir ?? join(dir, "home");
  const ownsDir = !callerDir && options.dataDir === undefined;

  let faux: ReturnType<typeof fauxProvider> | undefined;
  let models = options.models;
  if (typeof options.faux === "object") {
    faux = options.faux;
  } else if (options.faux === true || (options.faux === undefined && models === undefined)) {
    faux = fauxProvider({ models: (options.modelIds ?? [MODEL_ID]).map((id) => ({ id })) });
  }
  if (faux !== undefined) {
    if (options.responseFactory !== undefined) {
      faux.setResponses(
        Array.from({ length: 30 }, () => options.responseFactory as FauxResponseFactory),
      );
    }
    if (models === undefined) {
      const created = createModels();
      created.setProvider(faux.provider);
      models = created;
    }
  }

  const slot = faux && { provider: faux.provider.id, modelId: MODEL_ID };
  const defaultModelSlots =
    options.defaultModelSlots ?? (slot && { router: slot, workers: { Balanced: slot } });

  const {
    dir: _dir,
    dataDir: _dataDir,
    faux: _faux,
    modelIds: _modelIds,
    responseFactory: _rf,
    defaultModelSlots: _dms,
    models: _models,
    ...engineOptions
  } = options;
  const foreground = await startForegroundEngine({
    ...engineOptions,
    port: 0,
    dataDir: home,
    ...(models === undefined ? {} : { models }),
    ...(defaultModelSlots === undefined ? {} : { defaultModelSlots }),
  });
  let closed = false;
  return {
    foreground,
    engine: foreground.engine,
    client: createEeveeClient({ baseUrl: foreground.url }),
    url: foreground.url,
    dir,
    home,
    faux,
    models,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await foreground.close();
      } finally {
        if (ownsDir) {
          await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      }
    },
  };
}

export async function withTestEngine<T>(
  fn: (context: TestEngineContext) => Promise<T>,
  options: TestEngineOptions = {},
): Promise<T> {
  const context = await startTestEngine(options);
  try {
    return await fn(context);
  } finally {
    await context.close();
  }
}

export function ticketMutation(
  revision: number,
  requestId: string = crypto.randomUUID(),
): TicketMutationRequest {
  return { revision, requestId };
}
