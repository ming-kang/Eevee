import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  type FauxModelDefinition,
  type FauxProviderHandle,
  fauxProvider,
} from "@earendil-works/pi-ai";
import type { HarnessSettings, Storage } from "@earendil-works/pi-durable";
import {
  type AgentChange,
  type Conversation,
  createRegistry,
  defineExtension,
  type Extension,
  Harness,
  hook,
  type Registry,
  type ToolExecutionResult,
  ToolTask,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";

export type TestHarness = {
  readonly harness: Harness;
  readonly registry: Registry;
  readonly faux: FauxProviderHandle;
  readonly env: NodeExecutionEnv;
  readonly dir: string;
  createConversation(agent?: AgentChange): Promise<Conversation>;
  cleanup(): Promise<void>;
};

export type TestHarnessOptions = {
  readonly extensions?: readonly Extension[];
  readonly cwd?: string;
  readonly storage?: Storage;
  readonly env?: NodeExecutionEnv;
  readonly settings?: HarnessSettings;
  readonly model?: Omit<FauxModelDefinition, "id">;
};

export async function createTestHarness(options: TestHarnessOptions = {}): Promise<TestHarness> {
  const ownsDir = options.env === undefined;
  const dir = options.env?.cwd ?? (await mkdtemp(join(tmpdir(), "eevee-harness-test-")));
  const env = options.env ?? new NodeExecutionEnv({ cwd: options.cwd ?? dir });
  const faux = fauxProvider({ models: [{ id: "faux-1", ...options.model }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  for (const extension of options.extensions ?? []) {
    registry.install(extension);
  }
  const harness = await Harness.open(
    options.storage ?? new MemoryStorage(),
    {
      models,
      registry,
      env: () => env,
      ...(options.settings === undefined ? {} : { settings: options.settings }),
    },
    BACKGROUND_CONTEXT,
  );

  const providerId = faux.provider.id;
  return {
    harness,
    registry,
    faux,
    env,
    dir,
    createConversation: (agent) =>
      harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: { provider: providerId, modelId: "faux-1" },
            extensions: (options.extensions ?? []) as never,
            ...agent,
          },
        },
        BACKGROUND_CONTEXT,
      ),
    cleanup: async () => {
      await harness.close(BACKGROUND_CONTEXT);
      if (ownsDir) {
        await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  };
}

export function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part
        ? String((part as { text: unknown }).text)
        : "",
    )
    .join("");
}

export async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export type ToolResultEntry = {
  toolName?: string;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
  output?: unknown;
};

export async function toolResults(conversation: Conversation): Promise<ToolResultEntry[]> {
  const entries = await conversation.entries(
    { order: "ascending" },
    300,
    undefined,
    BACKGROUND_CONTEXT,
  );
  const results: ToolResultEntry[] = [];
  for (const entry of entries.items) {
    if (entry.kind !== "pi.tool-result") continue;
    const model = (entry as { model?: unknown[] }).model;
    const first = Array.isArray(model) ? (model[0] as ToolResultEntry | undefined) : undefined;
    if (first !== undefined) results.push(first);
  }
  return results;
}

export function captureExtension(captured: Map<string, ToolExecutionResult[]>): Extension {
  return defineExtension({
    name: "test.capture",
    hooks: [
      hook(ToolTask, {
        afterTool: (call, result) => {
          const list = captured.get(call.name) ?? [];
          list.push(structuredClone(result) as ToolExecutionResult);
          captured.set(call.name, list);
        },
      }),
    ],
  });
}

export type TransientHttpServer = {
  readonly url: string;
  count(method: string): number;
  close(): Promise<void>;
};

export type TransientHttpOptions = {
  readonly fail?: (method: string, attempt: number) => boolean;
  readonly result?: (method: string, params: Record<string, unknown>) => unknown;
};

export async function startTransientHttpServer(
  options: TransientHttpOptions = {},
): Promise<TransientHttpServer> {
  const counts = new Map<string, number>();
  const server = createServer((req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (!("id" in message)) {
        res.writeHead(202);
        res.end();
        return;
      }
      const method = String(message.method ?? "");
      const attempt = (counts.get(method) ?? 0) + 1;
      counts.set(method, attempt);
      if (options.fail?.(method, attempt) === true) {
        res.writeHead(503);
        res.end("transient failure");
        return;
      }
      const params =
        typeof message.params === "object" && message.params !== null
          ? (message.params as Record<string, unknown>)
          : {};
      const result =
        options.result?.(method, params) ??
        (method === "initialize"
          ? {
              protocolVersion: LATEST_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: "flaky-http", version: "1.0.0" },
            }
          : {});
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP address");
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    count: (method) => counts.get(method) ?? 0,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
