import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { LATEST_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { MCP_EXTENSION } from "../src/extension.ts";
import type { McpRole } from "../src/index.ts";
import {
  LIST_MCP_RESOURCE_TEMPLATES_TOOL_NAME,
  LIST_MCP_RESOURCES_TOOL_NAME,
  READ_MCP_RESOURCE_TOOL_NAME,
} from "../src/resources.ts";
import { createFakeView, createMcpView, FakeMcpServer } from "./fake-server.ts";
import {
  captureExtension,
  createTestHarness,
  extractText,
  startTransientHttpServer,
  toolResults,
} from "./harness.ts";

const toolCall = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

test("resource tools paginate, filter ui:// and profile=mcp-app, save binary blobs, and return structuredOutput", async () => {
  const saveDir = await mkdtemp(join(tmpdir(), "eevee-mcp-res-"));
  const docs = new FakeMcpServer([], { advertiseResources: true });
  docs.resourcesPages = {
    "": {
      resources: [
        {
          uri: "docs://guide",
          name: "guide",
          mimeType: "text/markdown",
          description: "User guide",
        },
        { uri: "ui://widget/panel", name: "panel", mimeType: "text/html" },
        { uri: "docs://app", name: "app", mimeType: "text/html; profile=mcp-app" },
      ],
      nextCursor: "page-2",
    },
    "page-2": {
      resources: [
        { uri: "docs://archive.bin", name: "archive", mimeType: "application/octet-stream" },
      ],
    },
  };
  docs.templatesPages = {
    "": {
      resourceTemplates: [
        { uriTemplate: "docs://item/{id}", name: "item", description: "Item by id" },
        { uriTemplate: "ui://template/{id}", name: "ui-tpl", mimeType: "text/html" },
      ],
      nextCursor: "tpl-2",
    },
    "tpl-2": { resourceTemplates: [{ uriTemplate: "docs://extra/{slug}", name: "extra" }] },
  };
  docs.readHandlers.set("docs://archive.bin", () => ({
    contents: [
      {
        uri: "docs://archive.bin",
        mimeType: "application/octet-stream",
        blob: Buffer.from("RAW-BYTES-123").toString("base64"),
      },
    ],
  }));
  docs.readHandlers.set("docs://app", () => ({
    contents: [
      { uri: "docs://app", mimeType: "text/html; profile=mcp-app", text: "<div>ui</div>" },
    ],
  }));

  const view = createFakeView({ docs }, [], {
    saveOutput: async (data, ext) => {
      const filePath = join(saveDir, `blob${ext}`);
      await writeFile(filePath, data);
      return filePath;
    },
  });
  const captured = new Map<string, ToolExecutionResult[]>();
  const th = await createTestHarness({ extensions: [captureExtension(captured)] });
  const unbind = view.bindRegistry(th.registry);

  try {
    const stableExtension = view.extension();
    const expectedMcpToolNames = [
      "tool_search",
      LIST_MCP_RESOURCE_TEMPLATES_TOOL_NAME,
      LIST_MCP_RESOURCES_TOOL_NAME,
      READ_MCP_RESOURCE_TOOL_NAME,
    ].sort();
    assert.deepEqual((stableExtension.tools ?? []).map((t) => t.name).sort(), expectedMcpToolNames);
    await view.apply([{ name: "docs", config: { command: "fake" } }], {
      scope: "local",
      cwd: process.cwd(),
      env: process.env,
    });
    assert.equal(view.status()[0]?.hasResources, true);
    assert.equal(view.extension(), stableExtension);
    const mcpTools = th.registry.snapshot().extension(MCP_EXTENSION)?.tools ?? [];
    assert.deepEqual(mcpTools.map((t) => t.name).sort(), expectedMcpToolNames);

    th.faux.setResponses([
      toolCall(LIST_MCP_RESOURCES_TOOL_NAME),
      toolCall(LIST_MCP_RESOURCE_TEMPLATES_TOOL_NAME),
      fauxAssistantMessage(
        [fauxToolCall(READ_MCP_RESOURCE_TOOL_NAME, { server: "docs", uri: "docs://archive.bin" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall(READ_MCP_RESOURCE_TOOL_NAME, { server: "docs", uri: "ui://widget/panel" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [fauxToolCall(READ_MCP_RESOURCE_TOOL_NAME, { server: "docs", uri: "docs://app" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);

    const conversation = await th.createConversation({ extensions: null });
    const sub = await conversation.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT);
    await sub.wait(BACKGROUND_CONTEXT);

    const listed = captured.get(LIST_MCP_RESOURCES_TOOL_NAME)?.[0]?.structuredOutput as {
      resources: { uri: string }[];
    };
    assert.deepEqual(
      listed.resources.map((r) => r.uri),
      ["docs://guide", "docs://archive.bin"],
    );
    const templates = captured.get(LIST_MCP_RESOURCE_TEMPLATES_TOOL_NAME)?.[0]
      ?.structuredOutput as {
      resourceTemplates: { uriTemplate: string }[];
    };
    assert.deepEqual(
      templates.resourceTemplates.map((t) => t.uriTemplate),
      ["docs://item/{id}", "docs://extra/{slug}"],
    );

    const readCalls = (await toolResults(conversation)).filter(
      (r) => r.toolName === READ_MCP_RESOURCE_TOOL_NAME,
    );
    assert.equal(readCalls.length, 3);
    const binaryText = extractText(readCalls[0]?.content);
    assert.ok(binaryText.includes("saved to"), `unexpected binaryText: ${binaryText}`);
    assert.equal(await readFile(join(saveDir, "blob.bin"), "utf8"), "RAW-BYTES-123");
    const readStructured = captured.get(READ_MCP_RESOURCE_TOOL_NAME)?.[0]?.structuredOutput as {
      server: string;
      contents: { uri: string; blob?: string; text?: string }[];
    };
    assert.equal(readStructured.server, "docs");
    assert.equal(readStructured.contents[0]?.uri, "docs://archive.bin");
    assert.equal(
      Buffer.from(readStructured.contents[0]?.blob ?? "", "base64").toString("utf8"),
      "RAW-BYTES-123",
    );
    assert.equal(readCalls[1]?.isError, true);
    assert.equal(readCalls[2]?.isError, true);
  } finally {
    unbind();
    await view.close();
    await th.cleanup();
    await rm(saveDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("resource tools enforce conversation-scoped server visibility (Router cannot read Worker-only resources)", async () => {
  const pub = new FakeMcpServer([], { advertiseResources: true });
  pub.resourcesPages = { "": { resources: [{ uri: "pub://readme", name: "readme" }] } };
  pub.readHandlers.set("pub://readme", () => ({
    contents: [{ uri: "pub://readme", text: "public text" }],
  }));
  const priv = new FakeMcpServer([], { advertiseResources: true });
  priv.resourcesPages = { "": { resources: [{ uri: "priv://secret", name: "secret" }] } };
  priv.readHandlers.set("priv://secret", () => ({
    contents: [{ uri: "priv://secret", text: "worker secret" }],
  }));

  const view = createFakeView({ pub, priv }, [
    { name: "pub", config: { command: "fake" } },
    { name: "priv", config: { command: "fake", roles: { router: false, worker: true } } },
  ]);
  const captured = new Map<string, ToolExecutionResult[]>();
  const th = await createTestHarness({ extensions: [captureExtension(captured)] });
  const unbind = view.bindRegistry(th.registry);

  try {
    await view.ready();
    const extensionsFor = (role: McpRole) => {
      const mcpNames = new Set(view.extensionNamesFor(role));
      return th.registry
        .snapshot()
        .installed()
        .filter((ext) => !ext.name.startsWith(MCP_EXTENSION) || mcpNames.has(ext.name));
    };

    th.faux.setResponses([
      toolCall(LIST_MCP_RESOURCES_TOOL_NAME),
      fauxAssistantMessage(
        [fauxToolCall(READ_MCP_RESOURCE_TOOL_NAME, { server: "priv", uri: "priv://secret" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("router-done"),
    ]);
    const routerConv = await th.createConversation({ extensions: extensionsFor("router") });
    await (await routerConv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const routerList = captured.get(LIST_MCP_RESOURCES_TOOL_NAME)?.[0]?.structuredOutput as {
      resources: { server: string; uri: string }[];
    };
    assert.deepEqual(
      routerList.resources.map((r) => r.server),
      ["pub"],
    );
    assert.equal(captured.get(READ_MCP_RESOURCE_TOOL_NAME)?.[0]?.isError, true);

    th.faux.setResponses([
      toolCall(LIST_MCP_RESOURCES_TOOL_NAME),
      fauxAssistantMessage(
        [fauxToolCall(READ_MCP_RESOURCE_TOOL_NAME, { server: "priv", uri: "priv://secret" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("worker-done"),
    ]);
    const workerConv = await th.createConversation({ extensions: extensionsFor("worker") });
    await (await workerConv.submit({ type: "input", content: "go" }, BACKGROUND_CONTEXT)).wait(
      BACKGROUND_CONTEXT,
    );
    const workerList = captured.get(LIST_MCP_RESOURCES_TOOL_NAME)?.[1]?.structuredOutput as {
      resources: { server: string; uri: string }[];
    };
    assert.deepEqual(workerList.resources.map((r) => r.server).sort(), ["priv", "pub"]);
    const workerPrivRead = captured.get(READ_MCP_RESOURCE_TOOL_NAME)?.[1];
    assert.equal(workerPrivRead?.isError, undefined);
    assert.ok(extractText(workerPrivRead?.output).includes("worker secret"));
  } finally {
    unbind();
    await view.close();
    await th.cleanup();
  }
});

test("read-only resource calls retry once on transient HTTP 5xx error", async () => {
  const http = await startTransientHttpServer({
    fail: (method, attempt) => method === "resources/read" && attempt === 1,
    result: (method) =>
      method === "initialize"
        ? {
            protocolVersion: LATEST_PROTOCOL_VERSION,
            capabilities: { resources: {} },
            serverInfo: { name: "http-res", version: "1.0.0" },
          }
        : method === "resources/read"
          ? { contents: [{ uri: "http://doc", text: "recovered after 503" }] }
          : {},
  });
  const view = createMcpView({
    servers: [{ name: "httpres", config: { type: "http", url: http.url } }],
    transientRetryDelayMs: 10,
  });
  try {
    await view.ready();
    const res = await view.readResource("httpres", "http://doc");
    assert.equal(http.count("resources/read"), 2);
    assert.equal(
      "text" in (res.contents[0] ?? {}) ? (res.contents[0] as { text: string }).text : "",
      "recovered after 503",
    );
  } finally {
    await view.close();
    await http.close();
  }
});
