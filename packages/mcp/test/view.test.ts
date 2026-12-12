import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MCP_EXTENSION,
  McpConnectionPool,
  type McpServerConfig,
  McpView,
  mcpServerExtensionName,
} from "../src/index.ts";
import { FakeMcpServer, fakeTransports, scope, TEST_CLIENT_INFO, waitFor } from "./fake-server.ts";

const SERVER_EXTENSION = mcpServerExtensionName("srv");

function setup() {
  const server = new FakeMcpServer();
  const pool = new McpConnectionPool({
    clientInfo: TEST_CLIENT_INFO,
    createTransport: fakeTransports({ srv: server }),
  });
  return {
    server,
    pool,
    createView: () => new McpView({ pool }),
    close: () => pool.close(),
  };
}

const servers = (config: Partial<McpServerConfig> = {}) => [
  { name: "srv", config: { command: "fake", ...config } as McpServerConfig },
];

test("presentation-only changes keep the connection and rebuild server extensions", async () => {
  const { server, createView, close } = setup();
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

test("transport changes swap the lease and close the retired connection", async () => {
  const { server, pool, createView, close } = setup();
  const view = createView();
  try {
    await view.apply(servers(), scope("project:a"));
    await view.apply(servers({ args: ["--v2"] }), scope("project:a"));
    assert.equal(server.openCount, 2);
    await waitFor(() => server.closeCount === 1, "retired connection to close");
    assert.equal(pool.size, 1);
    assert.equal(view.status()[0]?.status, "connected");
  } finally {
    await view.close();
    await close();
  }
});

test("views in one scope share stdio connections while other scopes get their own", async () => {
  const { server, pool, createView, close } = setup();
  const first = createView();
  const second = createView();
  const other = createView();
  try {
    await first.apply(servers(), scope("project:a", { cwd: "/repo-a" }));
    await second.apply(servers(), scope("project:a", { cwd: "/repo-a" }));
    await other.apply(servers(), scope("project:b", { cwd: "/repo-b" }));
    assert.deepEqual(server.openedCwds, ["/repo-a", "/repo-b"]);
    assert.equal(pool.size, 2);

    await first.close();
    assert.equal(server.liveCount, 2);
    assert.equal(second.status()[0]?.status, "connected");

    await second.close();
    await waitFor(() => server.liveCount === 1, "project:a connection to close");
    assert.equal(other.status()[0]?.status, "connected");
  } finally {
    await Promise.all([first.close(), second.close(), other.close()]);
    await close();
  }
});

test("disabled servers hold no connection and are excluded from role extension names", async () => {
  const { server, createView, close } = setup();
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
  const { createView, close } = setup();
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

test("applied() waits for connections bound by apply but not for later reconnects", async () => {
  const fast = new FakeMcpServer();
  const held = new FakeMcpServer();
  const pool = new McpConnectionPool({
    clientInfo: TEST_CLIENT_INFO,
    createTransport: fakeTransports({ fast, held }),
  });
  const view = new McpView({ pool });
  const entry = (name: string) => ({ name, config: { command: name } as McpServerConfig });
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
    release();
    await applied;
    assert.equal(view.status().find((snap) => snap.name === "held")?.status, "connected");

    const releaseReconnect = held.holdInitialize();
    const reconnecting = view.reconnect("held");
    await view.applied();
    assert.equal(view.status().find((snap) => snap.name === "held")?.status, "connecting");
    releaseReconnect();
    await reconnecting;
  } finally {
    await view.close();
    await pool.close();
  }
});
