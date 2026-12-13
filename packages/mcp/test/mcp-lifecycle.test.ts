import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  defineTool,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createCodemodeExtension } from "@eevee/agent";
import {
  isMcpServerEnabledForRole,
  MCP_EXTENSION,
  McpConnectionPool,
  type McpServerConfig,
  McpServerConnection,
  type McpServerEntry,
  McpServerLog,
  McpView,
  mcpServerExtensionName,
  resolveTransportSpec,
  validateMcpServerEntry,
} from "../src/index.ts";
import {
  createMcpView,
  FakeMcpServer,
  fakeTool,
  fakeTransports,
  LOCAL_SCOPE,
  scope,
  TEST_CLIENT_INFO,
} from "./fake-server.ts";
import {
  createTestHarness,
  extractText,
  startTransientHttpServer,
  toolResults,
  waitFor,
} from "./harness.ts";

const SERVER_EXTENSION = mcpServerExtensionName("srv");
const servers = (config: Partial<McpServerConfig> = {}) => [
  { name: "srv", config: { command: "fake", ...config } as McpServerConfig },
];

function viewSetup() {
  const server = new FakeMcpServer([fakeTool("ping")]);
  const pool = new McpConnectionPool({
    clientInfo: TEST_CLIENT_INFO,
    createTransport: fakeTransports({ srv: server }),
  });
  return { server, pool, createView: () => new McpView({ pool }), close: () => pool.close() };
}

test("creating a view does not block and ensureServerReady isolates fast server from slow sibling", async () => {
  const fast = new FakeMcpServer([fakeTool("ping", "Fast ping")]);
  const slow = new FakeMcpServer([fakeTool("hang", "Slow hang")]);
  slow.hangInitialize = true;
  const startedAt = Date.now();
  const view = createMcpView({
    servers: [
      { name: "fast", config: { command: "fast", exposure: "direct" } },
      { name: "slow", config: { command: "slow", exposure: "direct" } },
    ],
    createTransport: ({ entry }) =>
      entry.name === "fast" ? fast.createTransport() : slow.createTransport(),
  });
  try {
    assert.ok(Date.now() - startedAt < 100, "createMcpView must return immediately");
    await view.ensureServerReady("fast");
    assert.equal(view.status().find((s) => s.name === "fast")?.status, "connected");
    assert.equal(view.status().find((s) => s.name === "slow")?.status, "connecting");
    const ping = view
      .serverExtensions()
      .find((ext) => ext.name === mcpServerExtensionName("fast"))
      ?.tools?.find((t) => t.name === "mcp__fast__ping") as ToolRegistration;
    const result = await ping.execute({}, {} as never, BACKGROUND_CONTEXT);
    assert.equal("isError" in result ? result.isError : undefined, undefined);
    await assert.rejects(
      view.ensureServerReady("slow", 40),
      /Timed out waiting 40ms for MCP server "slow"/,
    );
    assert.equal(view.status().find((s) => s.name === "slow")?.status, "connecting");
  } finally {
    await view.close();
  }
});

test("HTTP connect retries once on transient 5xx while tool calls never retry", async () => {
  const http = await startTransientHttpServer({
    fail: (method, attempt) =>
      (method === "initialize" && attempt === 1) || method === "tools/call",
    result: (method) =>
      method === "tools/list"
        ? { tools: [fakeTool("mutate", "Non-idempotent action")] }
        : undefined,
  });
  const view = createMcpView({
    servers: [{ name: "flakyhttp", config: { type: "http", url: http.url, exposure: "direct" } }],
    transientRetryDelayMs: 10,
  });
  try {
    await view.ready();
    assert.equal(http.count("initialize"), 2);
    assert.equal(view.status()[0]?.status, "connected");
    const mutate = view
      .serverExtensions()[0]
      ?.tools?.find((t) => t.name === "mcp__flakyhttp__mutate");
    assert.ok(mutate);
    const callRes = await mutate.execute({}, {} as never, BACKGROUND_CONTEXT);
    assert.equal("isError" in callRes ? callRes.isError : undefined, true);
    assert.equal(http.count("tools/call"), 1);
  } finally {
    await view.close();
    await http.close();
  }
});

test("roots capability follows view roots and applying new roots broadcasts list_changed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-mcp-roots-"));
  const ws1 = join(dir, "workspace-one");
  const ws2 = join(dir, "workspace-two");
  const ws3 = join(dir, "workspace-three");
  await Promise.all([ws1, ws2, ws3].map((path) => mkdir(path, { recursive: true })));
  const noRootsServer = new FakeMcpServer();
  const withRootsServer = new FakeMcpServer();
  const rootServers: McpServerEntry[] = [{ name: "rootsrv", config: { command: "fake" } }];
  const viewWithoutRoots = createMcpView({
    servers: [{ name: "noroots", config: { command: "fake" } }],
    createTransport: () => noRootsServer.createTransport(),
  });
  const viewWithRoots = createMcpView({
    servers: rootServers,
    roots: [ws1, ws2],
    createTransport: () => withRootsServer.createTransport(),
  });
  try {
    await viewWithoutRoots.ready();
    assert.deepEqual(noRootsServer.lastInitializeCapabilities, {});
    await assert.rejects(noRootsServer.requestRoots(), /Method not found/);

    await viewWithRoots.ready();
    assert.deepEqual(withRootsServer.lastInitializeCapabilities, { roots: { listChanged: true } });
    assert.deepEqual((await withRootsServer.requestRoots()).roots, [
      { uri: pathToFileURL(ws1).href, name: basename(ws1) },
      { uri: pathToFileURL(ws2).href, name: basename(ws2) },
    ]);
    assert.equal(withRootsServer.rootsChangedCount, 0);

    await viewWithRoots.apply(rootServers, { ...LOCAL_SCOPE, roots: [ws2, ws3] });
    assert.equal(withRootsServer.openCount, 1);
    await waitFor(() => withRootsServer.rootsChangedCount === 1, "roots list_changed notification");
    assert.deepEqual((await withRootsServer.requestRoots()).roots, [
      { uri: pathToFileURL(ws2).href, name: basename(ws2) },
      { uri: pathToFileURL(ws3).href, name: basename(ws3) },
    ]);
  } finally {
    await viewWithoutRoots.close();
    await viewWithRoots.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("McpServerLog rotates files, caps ring buffers, and McpView captures stdio stderr and notifications/message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-mcp-logs-"));
  try {
    const unitLogPath = join(dir, "unit.log");
    const unitLog = new McpServerLog({
      logPath: unitLogPath,
      maxFileBytes: 120,
      maxLinesPerServer: 4,
      maxBytesPerServer: 220,
    });
    unitLog.recordStderr("s1", "partial ");
    unitLog.recordStderr("s1", "line one\nline two\n");
    for (let i = 3; i <= 7; i += 1) {
      unitLog.recordNotification("s1", { level: "warning", logger: "core", data: `msg-${i}` });
    }
    await unitLog.close();
    const ring = unitLog.getServerLogs("s1");
    assert.equal(ring.length, 4);
    assert.ok(ring.at(-1)?.includes("core: msg-7"));
    assert.ok((await readFile(`${unitLogPath}.1`, "utf8")).includes("[s1]"));

    const script = [
      'const readline = require("node:readline");',
      'process.stderr.write("stdio boot diagnostic\\n");',
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, logging: {} }, serverInfo: { name: "stdio-log", version: "1.0.0" } } }) + "\\n");',
      '  } else if (msg.method === "notifications/initialized") {',
      '    process.stderr.write("stdio ready stderr\\n");',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", logger: "srv", data: "hello from notification" } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\\n");',
      "  }",
      "});",
    ].join("\n");
    const viewLogPath = join(dir, "logs", "mcp.log");
    const view = createMcpView({
      logPath: viewLogPath,
      servers: [{ name: "stdiolog", config: { command: process.execPath, args: ["-e", script] } }],
    });
    try {
      await view.ready();
      await waitFor(() => {
        const logs = view.logs("stdiolog");
        return (
          logs.some((l) => l.includes("stdio boot diagnostic")) &&
          logs.some((l) => l.includes("stdio ready stderr")) &&
          logs.some((l) => l.includes("hello from notification"))
        );
      }, "stdio stderr and notification logs");
      const snap = view.status()[0];
      assert.equal(snap?.transport, "stdio");
      assert.ok(snap?.recentLogs?.some((l) => l.includes("stdio ready stderr")));
    } finally {
      await view.close();
    }
    const diskLog = await readFile(viewLogPath, "utf8");
    assert.ok(diskLog.includes("[stdiolog] [stderr] stdio boot diagnostic"));
    assert.ok(diskLog.includes("[stdiolog] [mcp:info] srv: hello from notification"));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("roles config validation and degraded refresh transitions", async () => {
  const valid = validateMcpServerEntry("worker-only", {
    command: "run",
    roles: { router: false, worker: true },
  });
  assert.notEqual(typeof valid, "string");
  if (typeof valid !== "string") {
    assert.equal(isMcpServerEnabledForRole(valid, "router"), false);
    assert.equal(isMcpServerEnabledForRole(valid, "worker"), true);
  }
  assert.match(
    String(validateMcpServerEntry("bad1", { command: "x", roles: "router" })),
    /roles must be an object/,
  );
  assert.match(
    String(validateMcpServerEntry("bad2", { command: "x", roles: { router: "no" } })),
    /roles\.router must be a boolean/,
  );
  assert.match(
    String(validateMcpServerEntry("bad3", { command: "x", roles: { dreamer: true } })),
    /unknown key "dreamer"/,
  );

  const srv = new FakeMcpServer([fakeTool("act", "Act")]);
  const view = createMcpView({
    servers: [
      { name: "worker-only", config: { command: "fake", roles: { router: false, worker: true } } },
    ],
    createTransport: () => srv.createTransport(),
  });
  try {
    await view.ready();
    const snap = view.status()[0];
    assert.deepEqual(snap?.roles, { router: false, worker: true });
    assert.equal(snap?.exposure, "direct");
    assert.equal(snap?.tools?.[0]?.exposure, "direct");
    srv.failToolsList = true;
    srv.pushToolsChanged();
    await waitFor(() => view.status()[0]?.status === "degraded", "degraded status");
    assert.match(view.status()[0]?.error ?? "", /Failed to refresh tools/);
    srv.failToolsList = false;
    srv.pushToolsChanged();
    await waitFor(() => view.status()[0]?.status === "connected", "recovered connected status");
    assert.equal(view.status()[0]?.error, undefined);
  } finally {
    await view.close();
  }
});

test("concurrent reconnect and reload replacing server config does not reconnect retired runtime", async () => {
  const oldServer = new FakeMcpServer([fakeTool("old_tool", "Old")]);
  const newServer = new FakeMcpServer([fakeTool("new_tool", "New")]);
  let releaseClose!: () => void;
  oldServer.closeDelay = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  let closeStarted = false;
  oldServer.onCloseStart = () => {
    closeStarted = true;
  };
  const view = createMcpView({
    servers: [{ name: "srv", config: { command: "old-cmd", exposure: "direct" } }],
    createTransport: ({ entry }) =>
      "command" in entry.config && entry.config.command === "old-cmd"
        ? oldServer.createTransport()
        : newServer.createTransport(),
  });
  try {
    await view.ready();
    assert.equal(oldServer.openCount, 1);
    assert.equal(newServer.openCount, 0);
    const reconnectPromise = view.reconnect("srv");
    await waitFor(() => closeStarted, "reconnect close start");
    const reloadPromise = view.apply(
      [{ name: "srv", config: { command: "new-cmd", exposure: "direct" } }],
      LOCAL_SCOPE,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseClose();
    await Promise.all([reconnectPromise, reloadPromise]);
    assert.equal(oldServer.openCount, 1, "retired old config must never reconnect");
    assert.equal(oldServer.closeCount, 1, "old transport must be closed");
    assert.equal(newServer.openCount, 1, "new config must connect once");
    assert.equal(newServer.closeCount, 0, "new transport must remain open");
    const snap = view.status().find((s) => s.name === "srv");
    assert.equal(snap?.status, "connected");
    assert.deepEqual(
      snap?.tools?.map((t) => t.name),
      ["new_tool"],
    );
  } finally {
    await view.close();
  }
});

test("McpServerConnection epoch isolation ignores stale connect failures and closes stale transports", async () => {
  const srv = new FakeMcpServer([fakeTool("ping", "Ping")]);
  const log = new McpServerLog();
  let stateChanges = 0;
  let attempt = 0;
  let releaseHangingInit!: () => void;
  const hangingInit = new Promise<void>((resolve) => {
    releaseHangingInit = resolve;
  });
  const conn = new McpServerConnection({
    spec: resolveTransportSpec(
      { name: "epoch-srv", config: { command: "fake", exposure: "direct" } },
      { ...LOCAL_SCOPE, env: {} },
    ),
    clientInfo: { name: "test", version: "0.0.1" },
    defaultTimeoutMs: 5_000,
    readyTimeoutMs: 5_000,
    transientRetryDelayMs: 10,
    log,
    createTransport: () => {
      attempt += 1;
      if (attempt === 1) {
        const inner = srv.createTransport();
        return {
          start: () => inner.start(),
          send: async (message) => {
            if ("method" in message && message.method === "initialize") await hangingInit;
            return inner.send(message);
          },
          onMessage: (listener) => inner.onMessage(listener),
          onError: (listener) => inner.onError(listener),
          onClose: (listener) => inner.onClose(listener),
          close: () => inner.close(),
        };
      }
      return srv.createTransport();
    },
    onStateChange: () => {
      stateChanges += 1;
    },
  });
  try {
    assert.equal(conn.currentEpoch, 0);
    const staleConnect = conn.connect(true);
    staleConnect.catch(() => undefined);
    await waitFor(() => attempt === 1, "first attempt started");
    assert.equal(conn.currentEpoch, 1);
    const reconnectPromise = conn.reconnect();
    assert.equal(conn.currentEpoch, 2);
    releaseHangingInit();
    await reconnectPromise;
    await assert.rejects(staleConnect);
    assert.equal(conn.status, "connected");
    assert.equal(conn.currentEpoch, 2);
    assert.equal(srv.openCount, 2);
    assert.equal(srv.closeCount, 1);
    assert.ok(stateChanges >= 2);
    const closePromise = conn.close();
    assert.equal(conn.status, "closed");
    assert.equal(conn.currentEpoch, 3);
    await closePromise;
    await assert.rejects(conn.connect(true), /is closed/);
    await conn.reconnect();
    assert.equal(conn.status, "closed");
  } finally {
    await conn.close();
    await log.close();
  }
});

test("McpView caches unchanged server extensions across sibling state transitions and skips redundant registry installs", async () => {
  const alpha = new FakeMcpServer([fakeTool("alpha_v1", "Alpha v1")]);
  const beta = new FakeMcpServer([fakeTool("beta_v1", "Beta v1")]);
  beta.hangInitialize = true;
  const alphaEntry: McpServerEntry = {
    name: "alpha",
    config: { command: "alpha", exposure: "direct" },
  };
  const betaEntry: McpServerEntry = {
    name: "beta",
    config: { command: "beta", exposure: "direct" },
  };
  const view = createMcpView({
    createTransport: ({ entry }) =>
      entry.name === "alpha" ? alpha.createTransport() : beta.createTransport(),
  });
  const registry = createRegistry();
  const installedNames: string[] = [];
  const uninstalledNames: string[] = [];
  const spyRegistry = {
    snapshot: () => registry.snapshot(),
    subscribe: (listener: () => void) => registry.subscribe(listener),
    install: (extension: Parameters<typeof registry.install>[0]) => {
      installedNames.push(extension.name);
      registry.install(extension);
    },
    uninstall: (extension: Parameters<typeof registry.uninstall>[0]) => {
      uninstalledNames.push(extension.name);
      registry.uninstall(extension);
    },
  };
  const unbind = view.bindRegistry(spyRegistry);
  const extensionOf = (name: string) => view.serverExtensions().find((ext) => ext.name === name);
  try {
    assert.deepEqual(installedNames, [MCP_EXTENSION]);
    installedNames.length = 0;
    const applied = view.apply([alphaEntry, betaEntry], LOCAL_SCOPE);
    assert.deepEqual(installedNames, [
      mcpServerExtensionName("alpha"),
      mcpServerExtensionName("beta"),
    ]);
    installedNames.length = 0;
    const initialBetaExt = extensionOf(mcpServerExtensionName("beta"));
    await view.ensureServerReady("alpha");
    await waitFor(
      () => view.status().find((s) => s.name === "alpha")?.status === "connected",
      "alpha connected",
    );
    assert.equal(extensionOf(mcpServerExtensionName("beta")), initialBetaExt);
    assert.deepEqual(installedNames, [mcpServerExtensionName("alpha")]);
    installedNames.length = 0;

    const alphaExtBefore = extensionOf(mcpServerExtensionName("alpha"));
    alpha.tools = [fakeTool("alpha_v2", "Alpha v2")];
    alpha.pushToolsChanged();
    await waitFor(
      () =>
        extensionOf(mcpServerExtensionName("alpha"))?.tools?.some(
          (t) => t.name === "mcp__alpha__alpha_v2",
        ) ?? false,
      "alpha v2 tool update",
    );
    const alphaExtAfter = extensionOf(mcpServerExtensionName("alpha"));
    assert.notEqual(alphaExtAfter, alphaExtBefore);
    assert.equal(extensionOf(mcpServerExtensionName("beta")), initialBetaExt);
    assert.deepEqual(installedNames, [mcpServerExtensionName("alpha")]);
    installedNames.length = 0;

    await view.apply([alphaEntry], LOCAL_SCOPE);
    await applied;
    assert.deepEqual(uninstalledNames, [mcpServerExtensionName("beta")]);
    assert.deepEqual(installedNames, []);
    assert.equal(extensionOf(mcpServerExtensionName("alpha")), alphaExtAfter);
  } finally {
    unbind();
    await view.close();
  }
});

test("presentation-only changes keep the connection and rebuild server extensions", async () => {
  const { server, createView, close } = viewSetup();
  const view = createView();
  try {
    await view.apply(servers(), scope("project:a"));
    const before = view.serverExtensions()[0];
    assert.deepEqual(view.extensionNamesFor("router"), [MCP_EXTENSION, SERVER_EXTENSION]);
    await view.apply(
      servers({
        description: "Docs",
        timeout: 5,
        exposure: "direct",
        roles: { router: false, worker: true },
      }),
      scope("project:a"),
    );
    assert.equal(server.openCount, 1);
    assert.equal(server.closeCount, 0);
    assert.notEqual(view.serverExtensions()[0], before);
    assert.equal(view.status()[0]?.description, "Docs");
    assert.deepEqual(view.extensionNamesFor("router"), [MCP_EXTENSION]);
    assert.deepEqual(view.extensionNamesFor("worker"), [MCP_EXTENSION, SERVER_EXTENSION]);
  } finally {
    await view.close();
    await close();
  }
});

test("disabled servers hold no connection and are excluded from role extension names", async () => {
  const { server, createView, close } = viewSetup();
  const view = createView();
  try {
    await view.apply(servers({ enabled: false }), scope("project:a"));
    assert.equal(server.openCount, 0);
    assert.equal(view.status()[0]?.status, "disabled");
    assert.deepEqual(view.extensionNamesFor("worker"), [MCP_EXTENSION]);
    assert.deepEqual(view.serverExtensions(), []);
    await view.apply(servers(), scope("project:a"));
    assert.equal(server.openCount, 1);
    assert.deepEqual(view.extensionNamesFor("worker"), [MCP_EXTENSION, SERVER_EXTENSION]);
  } finally {
    await view.close();
    await close();
  }
});

test("re-applying an unchanged configuration does not notify subscribers", async () => {
  const { createView, close } = viewSetup();
  const view = createView();
  let notifications = 0;
  view.subscribe(() => {
    notifications += 1;
  });
  try {
    await view.apply(servers(), scope("project:a", { roots: ["/repo-a"] }));
    const afterFirst = notifications;
    await view.apply(servers(), scope("project:a", { roots: ["/repo-a", "/repo-b"] }));
    assert.equal(notifications, afterFirst);
    await view.apply(servers({ description: "Docs" }), scope("project:a"));
    assert.equal(notifications, afterFirst + 1);
  } finally {
    await view.close();
    await close();
  }
});

test("applied() waits for bound connections not later reconnects, and namespace is pending while connecting", async () => {
  const fast = new FakeMcpServer([fakeTool("ping")]);
  const held = new FakeMcpServer([]);
  const pool = new McpConnectionPool({
    clientInfo: TEST_CLIENT_INFO,
    createTransport: fakeTransports({ fast, held }),
  });
  const view = new McpView({ pool });
  const entry = (name: string): McpServerEntry => ({ name, config: { command: name } });
  const heldPending = () =>
    view.serverExtensions().find((ext) => ext.name === mcpServerExtensionName("held"))?.namespace
      ?.pending;
  try {
    await view.apply([entry("fast")], scope("project:a"));
    const release = held.holdInitialize();
    void view.apply([entry("fast"), entry("held")], scope("project:a"));
    let settled = false;
    const applied = view.applied().then(() => {
      settled = true;
    });
    await waitFor(() => held.openCount === 1, "held server to open");
    assert.equal(settled, false);
    assert.equal(heldPending(), true);
    release();
    await applied;
    assert.equal(view.status().find((snap) => snap.name === "held")?.status, "connected");
    assert.equal(heldPending(), undefined);

    const releaseReconnect = held.holdInitialize();
    const reconnecting = view.reconnect("held");
    assert.equal(heldPending(), true);
    await view.applied();
    assert.equal(view.status().find((snap) => snap.name === "held")?.status, "connecting");
    assert.equal(heldPending(), true);
    releaseReconnect();
    await reconnecting;
    assert.equal(heldPending(), undefined);
  } finally {
    await view.close();
    await pool.close();
  }
});

test("a codemode script started while a server connects calls its tool once it is connected", async () => {
  const server = new FakeMcpServer([fakeTool("ping")]);
  const pool = new McpConnectionPool({
    clientInfo: TEST_CLIENT_INFO,
    createTransport: fakeTransports({ srv: server }),
  });
  const view = new McpView({ pool });
  const finishConnecting = server.holdInitialize();
  const th = await createTestHarness({
    extensions: [
      createCodemodeExtension(),
      defineExtension({
        name: "test.connect",
        tools: [
          defineTool({
            name: "finish_connecting",
            description: "Lets the MCP server finish connecting.",
            parameters: obj({}),
            execute: async () => {
              finishConnecting();
              return { output: [{ type: "text", text: "released" }] };
            },
          }),
        ],
      }),
    ],
  });
  const unbind = view.bindRegistry(th.registry);
  try {
    void view.apply(servers(), scope("project:a"));
    const conversation = await th.createConversation({ extensions: null });
    th.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("codemode", {
            code: [
              "await tools.finish_connecting({});",
              "return (await tools.mcp__srv__ping({})).content[0].text;",
            ].join("\n"),
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const submission = await conversation.submit(
      { type: "input", content: "ping the server" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const codemode = (await toolResults(conversation)).find((r) => r.toolName === "codemode");
    assert.match(extractText(codemode?.content), /called from/);
  } finally {
    unbind();
    await view.close();
    await pool.close();
    await th.cleanup();
  }
});
