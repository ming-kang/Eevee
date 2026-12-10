import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type Tool } from "@earendil-works/pi-ai";
import { makeStrictJsonSchema } from "@earendil-works/pi-ai/api/constrained-sampling";
import {
  type Conversation,
  defineExtension,
  type Extension,
  hook,
  type ToolExecutionResult,
  type ToolRegistration,
  ToolTask,
} from "@earendil-works/pi-durable";
import {
  type CallToolResult,
  LATEST_PROTOCOL_VERSION,
  type Tool as McpTool,
  type McpTransport,
  PipeTransport,
} from "@earendil-works/pi-mcp";
import { createCodemodeExtension } from "@eevee/agent";
import { MCP_SERVERS_CHARACTER_BUDGET, renderMcpServersSection } from "../src/extension.ts";
import {
  adaptMcpTools,
  convertMcpResult,
  createMcpResultSchema,
  getMcpToolExposure,
  MCP_EXTENSION,
  type McpScopeContext,
  type McpServerEntry,
  type McpStdioServerConfig,
  type McpView,
  mcpServerExtensionName,
  mergeMcpServerOverride,
  parseMcpConfig,
  resolveEffectiveMcpServers,
  resolveServerEnv,
  resolveServerHeaders,
  sanitizeMcpToolParameters,
  synthesizeOfflineMcpSnapshots,
  validateMcpServerEntry,
} from "../src/index.ts";
import { createTestHarness, extractText } from "./harness.ts";
import { type CreateMcpViewOptions, createMcpView } from "./view-fixture.ts";

type FakeCallHandler = (
  name: string,
  args: Record<string, unknown>,
) => CallToolResult | Promise<CallToolResult>;

type PipeLink = {
  readonly onStdout: (bytes: Uint8Array) => void;
  readonly exited: Promise<void>;
  readonly finish: () => void;
  buffer: string;
  closed: boolean;
};

class FakeMcpServer {
  tools: McpTool[];
  instructions?: string;
  failInitialize = false;
  callHandler: FakeCallHandler = () => ({ content: [{ type: "text", text: "ok" }] });
  connectCount = 0;
  initializeCount = 0;
  listToolsCount = 0;
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  private link?: PipeLink;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  constructor(tools: McpTool[] = [], options: { instructions?: string } = {}) {
    this.tools = [...tools];
    this.instructions = options.instructions;
  }

  createTransport(): McpTransport {
    return new PipeTransport({
      closeTimeoutMs: 20,
      open: async (handlers) => {
        this.connectCount += 1;
        const link = this.attach(handlers.onStdout);
        return {
          write: (data) => this.receive(link, data),
          closeStdin: () => this.finish(link),
          close: () => this.finish(link),
          exited: link.exited,
        };
      },
    });
  }

  setTools(tools: McpTool[]): void {
    this.tools = [...tools];
  }

  pushToolsChanged(): void {
    if (this.link !== undefined && !this.link.closed) {
      this.send(this.link, { jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
  }

  drop(): void {
    if (this.link !== undefined) this.finish(this.link);
  }

  private attach(onStdout: (bytes: Uint8Array) => void): PipeLink {
    let finish = () => {};
    const exited = new Promise<void>((resolve) => {
      finish = () => resolve();
    });
    const link: PipeLink = { onStdout, exited, finish, buffer: "", closed: false };
    this.link = link;
    return link;
  }

  private finish(link: PipeLink): void {
    if (link.closed) return;
    link.closed = true;
    if (this.link === link) this.link = undefined;
    queueMicrotask(link.finish);
  }

  private send(link: PipeLink, message: Record<string, unknown>): void {
    if (link.closed) return;
    link.onStdout(this.encoder.encode(`${JSON.stringify(message)}\n`));
  }

  private receive(link: PipeLink, data: Uint8Array | string): void {
    if (link.closed) return;
    link.buffer += typeof data === "string" ? data : this.decoder.decode(data, { stream: true });
    for (;;) {
      const newline = link.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = link.buffer.slice(0, newline).trim();
      link.buffer = link.buffer.slice(newline + 1);
      if (line === "") continue;
      this.handleMessage(link, JSON.parse(line) as Record<string, unknown>);
    }
  }

  private handleMessage(link: PipeLink, message: Record<string, unknown>): void {
    if (!("id" in message)) return;
    const id = message.id as string | number;
    const method = message.method;
    if (method === "initialize") {
      this.initializeCount += 1;
      if (this.failInitialize) {
        this.send(link, {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "initialize failed" },
        });
        return;
      }
      this.send(link, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "fake-mcp", version: "1.0.0" },
          ...(this.instructions === undefined ? {} : { instructions: this.instructions }),
        },
      });
      return;
    }
    if (method === "tools/list") {
      this.listToolsCount += 1;
      this.send(link, { jsonrpc: "2.0", id, result: { tools: this.tools } });
      return;
    }
    if (method === "tools/call") {
      void this.handleCall(link, id, message.params);
      return;
    }
    this.send(link, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  }

  private async handleCall(link: PipeLink, id: string | number, params: unknown): Promise<void> {
    const request = typeof params === "object" && params !== null ? params : {};
    const name =
      typeof (request as { name?: unknown }).name === "string"
        ? (request as { name: string }).name
        : "";
    const args = (request as { arguments?: unknown }).arguments;
    const argsRecord =
      typeof args === "object" && args !== null && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
    this.calls.push({ name, args: argsRecord });
    try {
      const result = await this.callHandler(name, argsRecord);
      this.send(link, { jsonrpc: "2.0", id, result });
    } catch (error) {
      this.send(link, {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
}

function tool(
  name: string,
  description: string,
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

function stdioEntry(name: string, config: Partial<McpStdioServerConfig> = {}): McpServerEntry {
  return {
    name,
    config: { command: "fake-mcp-server", ...config } as McpStdioServerConfig,
  };
}

const LOCAL_SCOPE: McpScopeContext = { scope: "local", cwd: process.cwd(), env: process.env };

function createPipeView(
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

type ToolResultEntry = {
  toolName?: string;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
};

async function toolResults(conversation: Conversation): Promise<ToolResultEntry[]> {
  const entries = await conversation.entries({}, 300, undefined, BACKGROUND_CONTEXT);
  const results: ToolResultEntry[] = [];
  for (const entry of entries.items) {
    if (entry.kind !== "pi.tool-result") continue;
    const model = (entry as { model?: unknown[] }).model;
    const first = Array.isArray(model) ? (model[0] as ToolResultEntry) : undefined;
    if (first !== undefined) results.push(first);
  }
  return results;
}

function resultText(result: ToolResultEntry): string {
  return extractText(result.content);
}

function outputText(result: ToolExecutionResult): string {
  return extractText(result.output);
}

function required<T>(value: T | undefined, label = "value"): T {
  if (value === undefined) throw new Error(`expected ${label}`);
  return value;
}

function bracedEnvRef(name: string): string {
  return ["$", "{", name, "}"].join("");
}

async function executeRegistration(
  registration: ToolRegistration,
  args: Record<string, unknown> = {},
  context: Context = BACKGROUND_CONTEXT,
): Promise<ToolExecutionResult> {
  return (await registration.execute(args, {} as never, context)) as ToolExecutionResult;
}

function captureToolExecutionExtension(captured: Map<string, ToolExecutionResult[]>): Extension {
  return defineExtension({
    name: "eevee.test.capture",
    hooks: [
      hook(ToolTask, {
        afterTool: (call, result) => {
          const copy = structuredClone(result) as ToolExecutionResult;
          const list = captured.get(call.name) ?? [];
          list.push(copy);
          captured.set(call.name, list);
        },
      }),
    ],
  });
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("parseMcpConfig accepts stdio and HTTP configs, JSONC, BOM, and applies direct defaults", () => {
  const parsed = parseMcpConfig({
    mcpServers: {
      local: {
        command: "server-command",
        args: ["--serve"],
        env: { TOKEN: "$EEVEE_MCP_TEST_TOKEN" },
        description: "Local tools",
      },
      remote: {
        type: "http",
        url: "https://example.com/mcp",
        headers: { Authorization: `Bearer ${bracedEnvRef("EEVEE_MCP_TEST_TOKEN")}` },
        timeout: 5,
      },
    },
  });
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.servers.length, 2);
  assert.equal(parsed.servers[0]?.name, "local");
  assert.equal(parsed.servers[1]?.name, "remote");
  assert.equal(getMcpToolExposure(required(parsed.servers[0]).config, "anything"), "direct");

  const jsonc = parseMcpConfig(
    '\uFEFF{\n  // a comment\n  "mcpServers": {\n    /* block */\n    "docs": { "command": "docs-server" }\n  }\n}',
  );
  assert.deepEqual(jsonc.errors, []);
  assert.deepEqual(
    jsonc.servers.map((server) => server.name),
    ["docs"],
  );
});

test("validateMcpServerEntry accepts direct exposure and rejects invalid entries", () => {
  const valid = validateMcpServerEntry("scripts", {
    command: "run",
    exposure: "direct",
    toolExposure: { a: "direct", b: "direct" },
  });
  assert.notEqual(typeof valid, "string");
  if (typeof valid !== "string") {
    assert.equal(valid.exposure, "direct");
    assert.deepEqual(valid.toolExposure, { a: "direct", b: "direct" });
  }

  assert.match(String(validateMcpServerEntry("bad name", { command: "x" })), /invalid server name/);
  assert.match(
    String(validateMcpServerEntry("missing", {})),
    /needs either "command" \(stdio\) or "url"/,
  );
  assert.match(
    String(validateMcpServerEntry("bad-exposure", { command: "x", exposure: "sometimes" })),
    /exposure must be one of/,
  );
  assert.match(
    String(
      validateMcpServerEntry("bad-tool-exposure", {
        command: "x",
        toolExposure: { a: "sometimes" },
      }),
    ),
    /toolExposure "a" must be one of/,
  );
});

test("parseMcpConfig reports invalid JSON, invalid shapes, and namespace collisions", () => {
  assert.match(parseMcpConfig("{").errors[0] ?? "", /invalid MCP config JSON/);
  assert.deepEqual(parseMcpConfig({ mcpServers: [] as never }).servers, []);
  const mixed = parseMcpConfig({
    mcpServers: {
      good: { command: "good-server" },
      bad: {},
    },
  });
  assert.deepEqual(
    mixed.servers.map((server) => server.name),
    ["good"],
  );
  assert.equal(mixed.errors.length, 1);
  assert.match(
    parseMcpConfig({ mcpServers: [] as never }).errors[0] ?? "",
    /expected an object with an "mcpServers" object/,
  );

  const collision = parseMcpConfig({
    mcpServers: {
      "foo-bar": { command: "one" },
      foo_bar: { command: "two" },
    },
  });
  assert.deepEqual(
    collision.servers.map((server) => server.name),
    ["foo-bar"],
  );
  assert.match(collision.errors[0] ?? "", /conflicts with "foo-bar"/);
  assert.match(collision.errors[0] ?? "", /mcp__foo_bar/);
});

test("getMcpToolExposure applies exact matches before wildcard matches in object order", () => {
  const config = {
    command: "x",
    exposure: "hidden",
    toolExposure: {
      "get_*": "direct",
      get_me: "direct",
      "*delete*": "hidden",
      "get_file.*": "direct",
    },
  } as McpStdioServerConfig;
  assert.equal(getMcpToolExposure(config, "get_me"), "direct");
  assert.equal(getMcpToolExposure(config, "get_issue"), "direct");
  assert.equal(getMcpToolExposure(config, "get_file.txt"), "direct");
  assert.equal(getMcpToolExposure(config, "please_delete_now"), "hidden");
  assert.equal(getMcpToolExposure(config, "other"), "hidden");
});

test("resolveServerEnv and resolveServerHeaders interpolate dollar variables or fail clearly", () => {
  const baseEnv = {
    EEVEE_MCP_TEST_TOKEN: "secret-token",
    EEVEE_MCP_TEST_REGION: "test-region",
    EEVEE_MCP_EMPTY: "",
  };
  assert.deepEqual(
    resolveServerEnv(
      {
        TOKEN: "$EEVEE_MCP_TEST_TOKEN",
        REGION: `region-${bracedEnvRef("EEVEE_MCP_TEST_REGION")}`,
        LITERAL: "$$EEVEE_MCP_TEST_TOKEN",
      },
      baseEnv,
    ),
    {
      TOKEN: "secret-token",
      REGION: "region-test-region",
      LITERAL: "$EEVEE_MCP_TEST_TOKEN",
    },
  );
  assert.deepEqual(
    resolveServerHeaders(
      { Authorization: `Bearer ${bracedEnvRef("EEVEE_MCP_TEST_TOKEN")}` },
      baseEnv,
    ),
    { Authorization: "Bearer secret-token" },
  );
  assert.throws(
    () => resolveServerEnv({ MISSING: "$EEVEE_MCP_MISSING_TEST_VARIABLE" }, baseEnv),
    /env "MISSING".*EEVEE_MCP_MISSING_TEST_VARIABLE/,
  );
  assert.throws(
    () =>
      resolveServerEnv(
        { MISSING: `$EEVEE_MCP_MISSING_ONE x ${bracedEnvRef("EEVEE_MCP_MISSING_TWO")}` },
        baseEnv,
      ),
    /EEVEE_MCP_MISSING_ONE.*EEVEE_MCP_MISSING_TWO/,
  );
  assert.throws(
    () => resolveServerHeaders({ Authorization: bracedEnvRef("EEVEE_MCP_EMPTY") }, baseEnv),
    /header "Authorization".*EEVEE_MCP_EMPTY/,
  );
});

test("createMcpResultSchema relocates local refs beneath structuredContent", () => {
  const schema = createMcpResultSchema({
    type: "object",
    properties: {
      item: { $ref: "#/$defs/Item" },
      root: { $ref: "#" },
    },
    $defs: {
      Item: {
        type: "object",
        properties: { again: { $ref: "#/$defs/Item" } },
      },
    },
    examples: [{ $ref: "#/not-a-reference" }],
  }) as {
    properties: {
      structuredContent: {
        properties: { item: { $ref: string }; root: { $ref: string } };
        $defs: { Item: { properties: { again: { $ref: string } } } };
        examples: { $ref: string }[];
      };
    };
  };
  const structured = schema.properties.structuredContent;
  assert.equal(structured.properties.item.$ref, "#/properties/structuredContent/$defs/Item");
  assert.equal(structured.properties.root.$ref, "#/properties/structuredContent");
  assert.equal(
    structured.$defs.Item.properties.again.$ref,
    "#/properties/structuredContent/$defs/Item",
  );
  assert.deepEqual(structured.examples, [{ $ref: "#/not-a-reference" }]);
});

test("convertMcpResult converts resource links and binary resources and drops top-level _meta", async () => {
  const saved: { data: string | Uint8Array; extension: string; path: string }[] = [];
  const result = await convertMcpResult(
    "docs",
    "mixed",
    {
      content: [
        {
          type: "resource_link",
          uri: "file:///spec.pdf",
          name: "spec",
          title: "Specification",
          mimeType: "application/pdf",
          size: 2048,
          description: "read the spec",
        },
        {
          type: "resource",
          resource: {
            uri: "file:///data.bin",
            mimeType: "application/octet-stream",
            blob: Buffer.from("binary-data").toString("base64"),
          },
        },
      ],
      structuredContent: { ok: true },
      _meta: { secret: true },
    },
    {
      saveOutput: async (data, extension) => {
        const path = `/tmp/saved-${saved.length}${extension}`;
        saved.push({ data, extension, path });
        return path;
      },
    },
  );
  const text = outputText(result);
  assert.ok(
    text.includes(
      '[Resource file:///spec.pdf "Specification" (application/pdf, 2.0KB): read the spec. Read it with read_mcp_resource (server "docs")]',
    ),
  );
  assert.ok(
    text.includes(
      "[Binary resource file:///data.bin (application/octet-stream, 11B) saved to /tmp/saved-0.bin]",
    ),
  );
  assert.equal(saved.length, 1);
  assert.equal(Buffer.from(required(saved[0]).data as Uint8Array).toString("utf8"), "binary-data");
  const structured = result.structuredOutput as {
    content: unknown[];
    structuredContent: unknown;
    _meta?: unknown;
  };
  assert.deepEqual(structured.structuredContent, { ok: true });
  assert.equal(structured._meta, undefined);
  assert.equal(structured.content.length, 2);

  const binaryBlock = {
    type: "resource" as const,
    resource: {
      uri: "file:///data.bin",
      mimeType: "application/octet-stream",
      blob: Buffer.from("binary-data").toString("base64"),
    },
  };
  const withoutSaver = await convertMcpResult("docs", "mixed", { content: [binaryBlock] });
  assert.ok(
    outputText(withoutSaver).includes(
      "[binary resource file:///data.bin (application/octet-stream) omitted]",
    ),
  );
  const jsonResource = await convertMcpResult("docs", "mixed", {
    content: [
      {
        type: "resource",
        resource: {
          uri: "file:///data.json",
          mimeType: "application/json",
          blob: Buffer.from('{"ok":true}').toString("base64"),
        },
      },
    ],
  });
  assert.equal(outputText(jsonResource), '{"ok":true}');
});

test("adaptMcpTools applies exposure, naming, replay hints, and converts transport failures", async () => {
  const calls: {
    name: string;
    args: Record<string, unknown>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }[] = [];
  const registrations = adaptMcpTools({
    server: "odd-server",
    config: {
      command: "x",
      exposure: "hidden",
      toolExposure: { visible: "direct", "a-b": "direct", a_b: "direct", readonly: "direct" },
    },
    tools: [
      tool("visible", "Visible"),
      tool("hidden", "Hidden"),
      tool("a-b", "Dash"),
      tool("a_b", "Underscore"),
      tool("readonly", "Readonly", { readOnly: true }),
    ],
    timeoutMs: 1234,
    callTool: async (name, args, options) => {
      calls.push({ name, args, timeoutMs: options.timeoutMs, signal: options.signal });
      throw new Error("transport exploded");
    },
  });
  const names = registrations.map((registration) => registration.name);
  assert.equal(names.length, 4);
  assert.ok(names.includes("mcp__odd_server__visible"));
  assert.ok(!names.includes("mcp__odd_server__hidden"));
  assert.notEqual(names[1], names[2]);
  assert.equal(
    registrations.find((registration) => registration.name === "mcp__odd_server__visible")
      ?.deferred,
    undefined,
  );
  assert.equal(
    registrations.find((registration) => registration.name === "mcp__odd_server__readonly")?.replay,
    "safe",
  );

  const controller = new AbortController();
  const failed = await executeRegistration(
    required(registrations[0]),
    { query: "pineapple" },
    withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
  );
  assert.equal(failed.isError, true);
  assert.ok(outputText(failed).includes("transport exploded"));
  assert.deepEqual(failed.details, { server: "odd-server", tool: "visible" });
  assert.equal(calls.length, 1);
  assert.equal(required(calls[0]).name, "visible");
  assert.deepEqual(required(calls[0]).args, { query: "pineapple" });
  assert.equal(required(calls[0]).timeoutMs, 1234);
  assert.equal(required(calls[0]).signal, controller.signal);
});

test("sanitizeMcpToolParameters guarantees a root object schema without top-level combinators", () => {
  const fromAnyOf = sanitizeMcpToolParameters({
    anyOf: [
      {
        type: "object",
        properties: { action: { enum: ["a"] }, id: { type: "string" } },
        required: ["action", "id"],
      },
      {
        type: "object",
        properties: { action: { enum: ["b"] }, query: { type: "string" } },
        required: ["action"],
      },
    ],
  });
  assert.equal(fromAnyOf.type, "object");
  assert.equal("anyOf" in fromAnyOf, false);
  assert.deepEqual(Object.keys(fromAnyOf.properties as Record<string, unknown>).sort(), [
    "action",
    "id",
    "query",
  ]);
  assert.equal(
    (fromAnyOf.properties as Record<string, Record<string, unknown>>).action?.type,
    "string",
  );
  assert.deepEqual(fromAnyOf.required, ["action"]);

  const fromAllOf = sanitizeMcpToolParameters({
    allOf: [
      { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
      { type: "object", properties: { b: { type: "number" } }, required: ["b"] },
    ],
  });
  assert.equal(fromAllOf.type, "object");
  assert.equal("allOf" in fromAllOf, false);
  assert.deepEqual(fromAllOf.required, ["a", "b"]);

  const fromNonObject = sanitizeMcpToolParameters({ type: "string" });
  assert.deepEqual(fromNonObject, { type: "object", properties: {} });

  const [adapted] = adaptMcpTools({
    server: "quirky",
    config: { command: "x", exposure: "direct" },
    tools: [
      tool("union_tool", "Union tool", {
        inputSchema: {
          oneOf: [
            { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
            { type: "object", properties: { y: { type: "number" } }, required: ["y"] },
          ],
        },
      }),
    ],
    timeoutMs: 1000,
    callTool: async () => ({ content: [] }),
  });
  const params = required(adapted).parameters as Record<string, unknown>;
  assert.equal(params.type, "object");
  assert.equal("oneOf" in params, false);
});

test("undeclarable MCP tools are tools-only for direct and deferred exposure but remain codemode-callable", async () => {
  const server = new FakeMcpServer([
    tool("normal_direct", "Normal direct tool", {
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
    }),
    tool("vector_search", "Vector search tool", {
      inputSchema: { type: "object", properties: { $vectorSearch: { type: "string" } } },
    }),
    tool("nested_window", "Nested window tool", {
      inputSchema: {
        type: "object",
        properties: {
          window: {
            type: "object",
            properties: { "StartTime<": { type: "string" } },
          },
        },
      },
    }),
    tool("deferred_ok", "Deferred normal tool", {
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
    }),
    tool("deferred_vector", "Deferred vector tool", {
      inputSchema: { type: "object", properties: { $vectorSearch: { type: "string" } } },
    }),
    tool("hidden_bad", "Hidden vector tool", {
      inputSchema: { type: "object", properties: { $vectorSearch: { type: "string" } } },
    }),
  ]);
  server.callHandler = (name, args) => ({
    content: [{ type: "text", text: `${name}:${JSON.stringify(args)}` }],
  });
  const view = createPipeView({ odd: server }, [
    stdioEntry("odd", {
      exposure: "direct",
      toolExposure: { deferred_ok: "deferred", deferred_vector: "deferred", hidden_bad: "hidden" },
    }),
  ]);
  const th = await createTestHarness({ extensions: [createCodemodeExtension()] });
  const unbind = view.bindRegistry(th.registry);
  try {
    await view.ready();
    const registrations = new Map(
      (
        view
          .serverExtensions()
          .find((extension) => extension.name === mcpServerExtensionName("odd"))?.tools ?? []
      ).map((registration) => [registration.name, registration]),
    );
    assert.equal(registrations.has("mcp__odd__hidden_bad"), false);
    for (const name of [
      "mcp__odd__vector_search",
      "mcp__odd__nested_window",
      "mcp__odd__deferred_vector",
    ]) {
      const registration = required(registrations.get(name), name);
      assert.deepEqual(registration.callers, ["tools"], name);
      assert.equal(registration.deferred, undefined, name);
    }
    const normalDirect = required(registrations.get("mcp__odd__normal_direct"));
    assert.equal(normalDirect.callers, undefined);
    assert.equal(normalDirect.deferred, undefined);
    const deferredOk = required(registrations.get("mcp__odd__deferred_ok"));
    assert.equal(deferredOk.callers, undefined);
    assert.equal(deferredOk.deferred, true);

    const conversation = await th.createConversation({ extensions: null });
    const agent = await conversation.agent(BACKGROUND_CONTEXT);
    const offered = agent.tools.map((entry) => entry.name);
    assert.ok(offered.includes("mcp__odd__normal_direct"));
    assert.ok(offered.includes("tool_search"));
    assert.ok(offered.includes("codemode"));
    for (const name of [
      "mcp__odd__vector_search",
      "mcp__odd__nested_window",
      "mcp__odd__deferred_vector",
      "mcp__odd__deferred_ok",
      "mcp__odd__hidden_bad",
    ]) {
      assert.ok(!offered.includes(name), `${name} must not be offered to the model`);
    }
    assert.deepEqual(
      agent.deferred.map((entry) => entry.name),
      ["mcp__odd__deferred_ok"],
    );
    const callable = agent.callable.map((entry) => entry.name);
    for (const name of [
      "mcp__odd__normal_direct",
      "mcp__odd__vector_search",
      "mcp__odd__nested_window",
      "mcp__odd__deferred_ok",
      "mcp__odd__deferred_vector",
    ]) {
      assert.ok(callable.includes(name), `${name} must remain callable by tools`);
    }
    assert.ok(!callable.includes("mcp__odd__hidden_bad"));

    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "vector", limit: 5 })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const searchSubmission = await conversation.submit(
      { type: "input", content: "search vector" },
      BACKGROUND_CONTEXT,
    );
    await searchSubmission.wait(BACKGROUND_CONTEXT);
    const searchResults = await toolResults(conversation);
    assert.equal(
      resultText(required(searchResults.find((result) => result.toolName === "tool_search"))),
      "No deferred tools matched.",
    );

    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: [
              'const vector = await tools.mcp__odd__vector_search({ "$vectorSearch": "pineapple" });',
              'const nested = await tools.mcp__odd__nested_window({ window: { "StartTime<": "2026-01-01T00:00:00Z" } });',
              "return { vector: vector.content[0].text, nested: nested.content[0].text };",
            ].join("\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const codeSubmission = await conversation.submit(
      { type: "input", content: "run vector search in codemode" },
      BACKGROUND_CONTEXT,
    );
    await codeSubmission.wait(BACKGROUND_CONTEXT);
    const codeResults = await toolResults(conversation);
    const codemodeResult = required(codeResults.find((result) => result.toolName === "codemode"));
    assert.equal(codemodeResult.isError, false, resultText(codemodeResult));
    const marker = "\nOutput:\n";
    const text = resultText(codemodeResult);
    const start = text.indexOf(marker);
    assert.ok(start >= 0, text.slice(0, 500));
    assert.deepEqual(JSON.parse(text.slice(start + marker.length).trim()), {
      vector: 'vector_search:{"$vectorSearch":"pineapple"}',
      nested: 'nested_window:{"window":{"StartTime<":"2026-01-01T00:00:00Z"}}',
    });
    assert.deepEqual(
      server.calls.map((call) => call.name),
      ["vector_search", "nested_window"],
    );
  } finally {
    unbind();
    await view.close();
    await th.cleanup();
  }
});

test("sanitizes nested nullable, const, array, object, and enum tool parameters for strict providers", () => {
  const schema = {
    type: "object",
    properties: {
      edits: {
        items: {
          properties: {
            path: {
              anyOf: [{ type: "string", description: "Branch description" }, { type: "null" }],
              description: "Path to edit",
            },
            enabled: { oneOf: [{ type: "null" }, { const: true, description: "Toggle" }] },
            count: { type: "integer", const: 2 },
            op: { const: "write" },
            mode: { enum: ["fast", "safe"] },
          },
        },
      },
    },
  };
  const original = structuredClone(schema);
  const sanitized = sanitizeMcpToolParameters(schema);
  assert.deepEqual(sanitized, {
    type: "object",
    properties: {
      edits: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Path to edit" },
            enabled: { type: "boolean", enum: [true], description: "Toggle" },
            count: { type: "integer", enum: [2] },
            op: { type: "string", enum: ["write"] },
            mode: { type: "string", enum: ["fast", "safe"] },
          },
        },
      },
    },
  });
  assert.deepEqual(schema, original);
  assert.doesNotThrow(() => makeStrictJsonSchema(sanitized as Tool["parameters"]));
});

test("normalizes compatible primitive unions and drops unsupported combinators without replacing explicit types", () => {
  const sanitized = sanitizeMcpToolParameters({
    properties: {
      choice: {
        oneOf: [{ const: "a" }, { enum: ["b", "c"] }, { type: "string", enum: ["d"] }],
      },
      numeric: { anyOf: [{ type: "number" }, { const: 2 }, { enum: [3, 4] }] },
      constrained: {
        type: "string",
        minLength: 2,
        anyOf: [{ type: "string" }, { type: "number" }],
        allOf: [{ type: "string", maxLength: 10 }],
        not: { const: "excluded" },
      },
    },
  });
  assert.deepEqual(sanitized.properties, {
    choice: { type: "string", enum: ["a", "b", "c", "d"] },
    numeric: { type: "number" },
    constrained: { type: "string", minLength: 2 },
  });
  assert.doesNotThrow(() => makeStrictJsonSchema(sanitized as Tool["parameters"]));
});

test("McpView renders no section without enabled servers", async () => {
  const view = createMcpView({ servers: [stdioEntry("off", { enabled: false })] });
  const extension = view.extension();
  assert.equal(extension.name, MCP_EXTENSION);
  const section = extension.sections?.find((candidate) => candidate.key === "mcp_servers");
  assert.equal(await section?.render({} as never, BACKGROUND_CONTEXT), undefined);
  assert.deepEqual(view.extensionNamesFor("router"), [MCP_EXTENSION]);
  await view.close();
});

test("MCP prompt index stays within its character budget", () => {
  const rendered = renderMcpServersSection(
    Array.from({ length: 200 }, (_, i) => ({
      name: `test${i}`,
      enabled: true,
      configEntry: stdioEntry(`test${i}`, {
        exposure: "deferred",
        description: "Long description ".repeat(30),
      }),
      status: "idle",
      tools: [],
      hasResources: false,
      timeoutMs: () => 100,
      callTool: async () => ({ content: [] }),
    })),
  );
  assert.equal(rendered?.length, MCP_SERVERS_CHARACTER_BUDGET);
  assert.match(rendered ?? "", /tool_search/);
  assert.match(rendered ?? "", /index truncated/);
});

test("deferred MCP tools are discovered by a CJK query and loaded only in that conversation", async () => {
  const server = new FakeMcpServer([tool("weather", "查询天气预报"), tool("notes", "保存笔记")]);
  const view = createPipeView({ docs: server }, [
    stdioEntry("docs", { exposure: "deferred", toolExposure: { notes: "hidden" } }),
  ]);
  const th = await createTestHarness();
  const unbind = view.bindRegistry(th.registry);
  try {
    await view.ready();
    const conversation = await th.createConversation({ extensions: null });
    const before = await conversation.agent(BACKGROUND_CONTEXT);
    assert.deepEqual(
      before.tools.map((entry) => entry.name),
      ["tool_search"],
    );
    assert.deepEqual(
      before.callable.map((entry) => entry.name),
      ["mcp__docs__weather"],
    );
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "天气", limit: 1 })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("mcp__docs__weather", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    assert.equal(
      resultText(required(results.find((result) => result.toolName === "tool_search"))),
      "Loaded 1 tools:\n- mcp__docs__weather: 查询天气预报",
    );
    assert.equal(
      results.find((result) => result.toolName === "mcp__docs__weather")?.isError,
      false,
    );
    assert.deepEqual(
      (await conversation.agent(BACKGROUND_CONTEXT)).tools.map((entry) => entry.name),
      ["tool_search", "mcp__docs__weather"],
    );
    const other = await th.createConversation({ extensions: null });
    assert.deepEqual(
      (await other.agent(BACKGROUND_CONTEXT)).tools.map((entry) => entry.name),
      ["tool_search"],
    );
  } finally {
    unbind();
    await view.close();
    await th.cleanup();
  }
});

test("deferred MCP tools are discovered by namespace text", async () => {
  const server = new FakeMcpServer([tool("alpha", "Alpha tool")]);
  const view = createPipeView({ srv: server }, [
    stdioEntry("srv", { exposure: "deferred", description: "Handles zxqvarium invoicing" }),
  ]);
  const th = await createTestHarness();
  const unbind = view.bindRegistry(th.registry);
  try {
    await view.ready();
    const conversation = await th.createConversation({ extensions: null });
    assert.deepEqual(
      (await conversation.agent(BACKGROUND_CONTEXT)).tools.map((entry) => entry.name),
      ["tool_search"],
    );
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("tool_search", { query: "zxqvarium", limit: 1 })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("mcp__srv__alpha", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    assert.equal(
      resultText(required(results.find((result) => result.toolName === "tool_search"))),
      "Loaded 1 tools:\n- mcp__srv__alpha: Alpha tool",
    );
    assert.equal(results.find((result) => result.toolName === "mcp__srv__alpha")?.isError, false);
    assert.deepEqual(
      (await conversation.agent(BACKGROUND_CONTEXT)).tools.map((entry) => entry.name),
      ["tool_search", "mcp__srv__alpha"],
    );
  } finally {
    unbind();
    await view.close();
    await th.cleanup();
  }
});

test("MCP isError results reach the model as errors via direct exposure", async () => {
  const failing = tool("fail", "Return a structured failure", {
    outputSchema: {
      type: "object",
      properties: { code: { type: "string" } },
      required: ["code"],
    },
  });
  const server = new FakeMcpServer([failing]);
  server.callHandler = () => ({
    content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
    structuredContent: { code: "bad" },
    isError: true,
  });
  const entry = stdioEntry("bad", { exposure: "direct" });
  const view = createPipeView({ bad: server }, [entry]);
  const captured = new Map<string, ToolExecutionResult[]>();
  const th = await createTestHarness({
    extensions: [captureToolExecutionExtension(captured)],
  });
  const unbind = view.bindRegistry(th.registry);
  try {
    await view.ready();
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__bad__fail", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation({ extensions: null });
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);

    const results = await toolResults(conversation);
    const mcp = results.find((result) => result.toolName === "mcp__bad__fail");
    assert.equal(mcp?.isError, true);
    assert.ok(resultText(mcp ?? {}).includes("MCP tool bad/fail returned an error"));
    const capturedResult = required(captured.get("mcp__bad__fail")?.[0]);
    assert.equal(capturedResult.isError, true);
    assert.deepEqual(
      (capturedResult.structuredOutput as { structuredContent: unknown }).structuredContent,
      { code: "bad" },
    );
  } finally {
    unbind();
    await view.close();
    await th.cleanup();
  }
});

test("large MCP output is middle-truncated for the model and saved in full", async () => {
  const large = tool("large", "Produce large output", {
    outputSchema: { type: "object", properties: { text: { type: "string" } } },
  });
  const server = new FakeMcpServer([large]);
  const fullText = `${"a".repeat(12_000)}MIDDLE-MARKER${"z".repeat(13_000)}`;
  server.callHandler = () => ({
    content: [{ type: "text", text: fullText }],
    structuredContent: { text: fullText },
  });
  const entry = stdioEntry("large-server", { exposure: "direct" });
  const captured = new Map<string, ToolExecutionResult[]>();
  const th = await createTestHarness({ extensions: [captureToolExecutionExtension(captured)] });
  const fullOutputPath = join(th.dir, "mcp-full-output.txt");
  let savedCalls = 0;
  const view = createPipeView({ "large-server": server }, [entry], {
    saveOutput: async (data, extension) => {
      savedCalls += 1;
      assert.equal(extension, ".txt");
      await writeFile(fullOutputPath, data);
      return fullOutputPath;
    },
  });
  const unbind = view.bindRegistry(th.registry);
  try {
    await view.ready();
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp__large_server__large", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation({ extensions: null });
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);

    const results = await toolResults(conversation);
    const mcp = results.find((result) => result.toolName === "mcp__large_server__large");
    assert.equal(mcp?.isError, false);
    const text = resultText(mcp ?? {});
    assert.ok(text.includes("Warning: truncated output"));
    assert.ok(text.includes("chars truncated"));
    assert.ok(!text.includes("MIDDLE-MARKER"));
    assert.ok(text.includes(`[Full output: ${fullOutputPath}`));
    assert.equal(
      (mcp?.details as { fullOutputPath?: string } | undefined)?.fullOutputPath,
      fullOutputPath,
    );
    assert.equal(savedCalls, 1);
    assert.equal(await readFile(fullOutputPath, "utf8"), fullText);

    const structured = captured.get("mcp__large_server__large")?.[0]?.structuredOutput as {
      content: { text?: string }[];
      structuredContent: { text: string };
    };
    assert.equal(structured.content[0]?.text, fullText);
    assert.equal(structured.structuredContent.text, fullText);
  } finally {
    unbind();
    await view.close();
    await th.cleanup();
  }
});

test("one failing server does not prevent a healthy server from connecting and serving tools", async () => {
  const broken = new FakeMcpServer([tool("broken_tool", "Broken")]);
  broken.failInitialize = true;
  const healthy = new FakeMcpServer([tool("healthy_tool", "Healthy")]);
  healthy.callHandler = () => ({ content: [{ type: "text", text: "healthy answer" }] });
  const entries = [stdioEntry("broken"), stdioEntry("healthy")];
  const view = createPipeView({ broken, healthy }, entries);
  try {
    await view.ready();
    const statuses = new Map(view.status().map((status) => [status.name, status]));
    assert.equal(statuses.get("broken")?.status, "failed");
    assert.match(statuses.get("broken")?.error ?? "", /initialize failed/);
    assert.equal(statuses.get("healthy")?.status, "connected");
    assert.equal(statuses.get("healthy")?.toolCount, 1);

    const extension = view
      .serverExtensions()
      .find((candidate) => candidate.name === mcpServerExtensionName("healthy"));
    const registration = extension?.tools?.find(
      (candidate) => candidate.name === "mcp__healthy__healthy_tool",
    );
    assert.ok(registration);
    const result = await executeRegistration(registration);
    assert.equal(result.isError, undefined);
    assert.equal(outputText(result), "healthy answer");
  } finally {
    await view.close();
  }
});

test("a dropped connection becomes disconnected and the next tool call lazily reconnects once", async () => {
  const server = new FakeMcpServer([tool("echo", "Echo")]);
  server.callHandler = (_name, args) => ({
    content: [{ type: "text", text: `echo ${String(args.value ?? "")}` }],
  });
  const view = createPipeView({ echoer: server }, [stdioEntry("echoer")]);
  try {
    await view.ready();
    assert.equal(server.connectCount, 1);
    server.drop();
    await waitFor(() => view.status()[0]?.status === "disconnected", "server to disconnect");

    const extension = view
      .serverExtensions()
      .find((candidate) => candidate.name === mcpServerExtensionName("echoer"));
    const registration = extension?.tools?.find(
      (candidate) => candidate.name === "mcp__echoer__echo",
    );
    assert.ok(registration);
    const result = await executeRegistration(registration, { value: "again" });
    assert.equal(result.isError, undefined);
    assert.equal(outputText(result), "echo again");
    assert.equal(server.connectCount, 2);
    assert.equal(view.status()[0]?.status, "connected");
  } finally {
    await view.close();
  }
});

test("tool list notifications and reload update bound registries live, and close tears down cleanly", async () => {
  const firstTool = tool("first", "First tool");
  const secondTool = tool("second", "Second tool");
  const alpha = new FakeMcpServer([firstTool]);
  const beta = new FakeMcpServer([tool("beta_tool", "Beta tool")]);
  const alphaEntry = stdioEntry("alpha");
  const betaEntry = stdioEntry("beta");
  const view = createPipeView({ alpha, beta }, [alphaEntry]);
  const th = await createTestHarness();
  const unbind = view.bindRegistry(th.registry);
  try {
    await view.ready();
    const alphaExtension = mcpServerExtensionName("alpha");
    const betaExtension = mcpServerExtensionName("beta");
    const alphaTools = () =>
      th.registry
        .snapshot()
        .extension(alphaExtension)
        ?.tools?.map((candidate) => candidate.name) ?? [];
    assert.deepEqual(alphaTools(), ["mcp__alpha__first"]);

    alpha.setTools([firstTool, secondTool]);
    alpha.pushToolsChanged();
    await waitFor(() => alphaTools().includes("mcp__alpha__second"), "live tool refresh");
    assert.deepEqual(alphaTools(), ["mcp__alpha__first", "mcp__alpha__second"]);

    const alphaConnections = alpha.connectCount;
    await view.apply([alphaEntry, betaEntry], LOCAL_SCOPE);
    assert.equal(alpha.connectCount, alphaConnections);
    assert.equal(beta.connectCount, 1);
    assert.ok(
      th.registry
        .snapshot()
        .extension(betaExtension)
        ?.tools?.some((candidate) => candidate.name === "mcp__beta__beta_tool"),
    );

    const describedAlpha = stdioEntry("alpha", { description: "Changed alpha" });
    await view.apply([describedAlpha, betaEntry], LOCAL_SCOPE);
    assert.equal(alpha.connectCount, alphaConnections);
    assert.equal(
      view.status().find((status) => status.name === "alpha")?.description,
      "Changed alpha",
    );

    const relaunchedAlpha = stdioEntry("alpha", { args: ["--changed"] });
    await view.apply([relaunchedAlpha, betaEntry], LOCAL_SCOPE);
    assert.equal(alpha.connectCount, alphaConnections + 1);
    assert.equal(view.status().find((status) => status.name === "alpha")?.status, "connected");

    await view.apply([betaEntry], LOCAL_SCOPE);
    assert.deepEqual(
      view.status().map((status) => status.name),
      ["beta"],
    );
    assert.equal(th.registry.snapshot().extension(alphaExtension), undefined);
    assert.notEqual(th.registry.snapshot().extension(betaExtension), undefined);

    await Promise.all([view.close(), view.close()]);
    assert.deepEqual(view.status(), []);
    assert.equal(beta.connectCount, 1);
    unbind();
    assert.equal(th.registry.snapshot().extension(betaExtension), undefined);
    assert.equal(th.registry.snapshot().extension(MCP_EXTENSION), undefined);
  } finally {
    await view.close();
    await th.cleanup();
  }
});

test("McpView.reconnect reconnects failed or connected servers, skips disabled, and rejects unknown or disabled targets", async () => {
  const alpha = new FakeMcpServer([tool("alpha_v1", "Alpha v1")]);
  const flaky = new FakeMcpServer([tool("recovered", "Recovered tool")]);
  flaky.failInitialize = true;
  const disabled = new FakeMcpServer([tool("off_tool", "Off")]);

  const view = createPipeView({ alpha, flaky, disabled }, [
    stdioEntry("alpha"),
    stdioEntry("flaky"),
    stdioEntry("disabled", { enabled: false }),
  ]);
  const th = await createTestHarness();
  const unbind = view.bindRegistry(th.registry);
  try {
    await view.ready();
    assert.equal(alpha.connectCount, 1);
    assert.equal(flaky.connectCount, 1);
    assert.equal(disabled.connectCount, 0);

    await assert.rejects(view.reconnect("missing"), /Unknown MCP server "missing"/);
    await assert.rejects(view.reconnect("disabled"), /MCP server "disabled" is disabled/);

    flaky.failInitialize = false;
    const afterFlaky = await view.reconnect("flaky");
    const flakySnap = afterFlaky.find((s) => s.name === "flaky");
    assert.equal(flakySnap?.status, "connected");
    assert.equal(flakySnap?.toolCount, 1);
    assert.equal(flakySnap?.error, undefined);
    assert.equal(flaky.connectCount, 2);
    assert.ok(
      th.registry
        .snapshot()
        .extension(mcpServerExtensionName("flaky"))
        ?.tools?.some((t) => t.name === "mcp__flaky__recovered"),
    );

    alpha.setTools([tool("alpha_v2", "Alpha v2")]);
    alpha.failInitialize = true;
    const failedSnap = (await view.reconnect("alpha")).find((s) => s.name === "alpha");
    assert.equal(failedSnap?.status, "failed");
    assert.equal(failedSnap?.toolCount, 0);
    assert.match(failedSnap?.error ?? "", /initialize failed/);

    alpha.failInitialize = false;
    const allSnaps = await view.reconnect();
    assert.equal(allSnaps.find((s) => s.name === "alpha")?.status, "connected");
    assert.equal(allSnaps.find((s) => s.name === "flaky")?.status, "connected");
    assert.equal(allSnaps.find((s) => s.name === "disabled")?.status, "disabled");
    assert.equal(disabled.connectCount, 0);
    assert.ok(
      th.registry
        .snapshot()
        .extension(mcpServerExtensionName("alpha"))
        ?.tools?.some((t) => t.name === "mcp__alpha__alpha_v2"),
    );

    await view.close();
    await assert.rejects(view.reconnect(), /MCP view is closed/);
  } finally {
    unbind();
    await view.close();
    await th.cleanup();
  }
});

test("mergeMcpServerOverride deep-merges roles and toolExposure while replacing scalar fields", () => {
  const merged = mergeMcpServerOverride(
    {
      command: "global-cmd",
      description: "Global",
      exposure: "direct",
      roles: { router: true, worker: true },
      toolExposure: { a: "direct", b: "hidden" },
    },
    {
      enabled: false,
      description: "Override",
      roles: { router: false },
      toolExposure: { b: "hidden", c: "direct" },
    },
  );
  assert.deepEqual(merged, {
    command: "global-cmd",
    enabled: false,
    description: "Override",
    exposure: "direct",
    roles: { router: false, worker: true },
    toolExposure: { a: "direct", b: "hidden", c: "direct" },
  });
});

test("resolveEffectiveMcpServers resolves overrides, standalone entries, and reports errors cleanly", () => {
  const globalServers: Record<string, unknown> = {
    shared: {
      command: "shared-cmd",
      roles: { router: true, worker: true },
      toolExposure: { ping: "direct" },
    },
    "foo-bar": { command: "foobar-cmd" },
  };

  const valid = resolveEffectiveMcpServers(globalServers, {
    shared: {
      enabled: false,
      roles: { router: false },
      toolExposure: { pong: "hidden" },
    },
    projonly: { type: "http", url: "https://example.com/mcp", exposure: "direct" },
  });
  assert.deepEqual(valid.errors, []);
  assert.deepEqual(
    valid.entries.map((entry) => entry.name),
    ["shared", "foo-bar", "projonly"],
  );
  assert.deepEqual(valid.effectiveServers.shared, {
    command: "shared-cmd",
    enabled: false,
    roles: { router: false, worker: true },
    toolExposure: { ping: "direct", pong: "hidden" },
  });
  assert.deepEqual(valid.normalizedProjectServers, {
    shared: {
      enabled: false,
      roles: { router: false },
      toolExposure: { pong: "hidden" },
    },
    projonly: { type: "http", url: "https://example.com/mcp", exposure: "direct" },
  });

  const invalid = resolveEffectiveMcpServers(globalServers, {
    nonobj: "bad",
    ghost: { enabled: false },
    broken: { type: "http", url: "not-a-url" },
    foo_bar: { command: "collide" },
  });
  assert.equal(invalid.errors.length, 4);
  assert.match(invalid.errors[0] ?? "", /must be an object/);
  assert.match(invalid.errors[1] ?? "", /needs either "command"/);
  assert.match(invalid.errors[2] ?? "", /url must be an http or https URL/);
  assert.match(invalid.errors[3] ?? "", /conflicts with "foo-bar"/);
  assert.deepEqual(Object.keys(invalid.normalizedProjectServers), ["foo_bar"]);

  const badOverrideStrict = resolveEffectiveMcpServers(globalServers, {
    shared: { exposure: "invalid" },
  });
  assert.equal(badOverrideStrict.errors.length, 1);
  assert.equal(
    badOverrideStrict.entries.some((entry) => entry.name === "shared"),
    false,
  );

  const badOverrideFallback = resolveEffectiveMcpServers(
    globalServers,
    { shared: { exposure: "invalid" } },
    { fallbackOnInvalidOverride: true },
  );
  assert.equal(badOverrideFallback.errors.length, 1);
  assert.equal(
    badOverrideFallback.entries.some((entry) => entry.name === "shared"),
    true,
  );
});

test("synthesizeOfflineMcpSnapshots matches snapshots of unconnected and disabled servers", async () => {
  const entries: McpServerEntry[] = [
    {
      name: "stdio-srv",
      config: {
        command: "run-srv",
        description: "Local server",
        exposure: "direct",
        roles: { router: true, worker: false },
      },
    },
    {
      name: "http-off",
      config: {
        type: "http",
        url: "https://example.com/mcp",
        enabled: false,
        roles: { router: false, worker: true },
      },
    },
  ];
  const offline = synthesizeOfflineMcpSnapshots(entries);
  assert.deepEqual(
    offline.map((snapshot) => snapshot.status),
    ["idle", "disabled"],
  );
  const view = createMcpView({ servers: [entries[1] as McpServerEntry] });
  try {
    assert.deepEqual(view.status(), offline.slice(1));
  } finally {
    await view.close();
  }
});
