import assert from "node:assert/strict";
import { test } from "node:test";
import { McpConnectionPool, type McpServerEntry, resolveTransportSpec } from "../src/index.ts";
import { FakeMcpServer, fakeTransports, scope, TEST_CLIENT_INFO } from "./fake-server.ts";
import { waitFor } from "./harness.ts";

const stdio = (config: Partial<{ args: string[]; description: string }> = {}): McpServerEntry => ({
  name: "srv",
  config: { command: "fake", ...config },
});

const http = (headers: Record<string, string>): McpServerEntry => ({
  name: "remote",
  config: { type: "http", url: "https://mcp.example.test/mcp", headers },
});

test("stdio connection identity is scoped and ignores presentation fields", () => {
  const key = (entry: McpServerEntry, context = scope("project:a")) =>
    resolveTransportSpec(entry, context).key;
  const base = key(stdio());

  assert.equal(
    key({
      name: "srv",
      config: {
        command: "fake",
        description: "Docs",
        timeout: 5,
        exposure: "direct",
        toolExposure: { ping: "hidden" },
        roles: { router: false, worker: true },
        enabled: true,
      },
    }),
    base,
  );
  assert.notEqual(key(stdio(), scope("project:b")), base);
  assert.notEqual(key(stdio({ args: ["--other"] })), base);
  assert.notEqual(key(stdio(), scope("project:a", { cwd: "/elsewhere" })), base);
  assert.notEqual(key(stdio(), scope("project:a", { env: { TOKEN: "x" } })), base);
});

test("HTTP connection identity is shared across scopes and tracks only referenced env", () => {
  const entry = http({ Authorization: "Bearer $TOKEN" });
  const key = (context: ReturnType<typeof scope>) => resolveTransportSpec(entry, context).key;
  const global = key(scope("global", { env: { TOKEN: "one", OTHER: "a" } }));

  assert.equal(
    key(scope("project:a", { cwd: "/repo", env: { TOKEN: "one", OTHER: "b" } })),
    global,
  );
  assert.notEqual(key(scope("global", { env: { TOKEN: "two", OTHER: "a" } })), global);

  const commandEntry = http({ Authorization: "!print-token" });
  const commandKey = (env: Record<string, string>) =>
    resolveTransportSpec(commandEntry, scope("global", { env })).key;
  assert.notEqual(commandKey({ OTHER: "a" }), commandKey({ OTHER: "b" }));
});

test("pool shares a connection between leases and closes it once the last lease is released", async () => {
  const server = new FakeMcpServer();
  const pool = new McpConnectionPool({
    clientInfo: TEST_CLIENT_INFO,
    createTransport: fakeTransports({ srv: server }),
  });
  try {
    const spec = resolveTransportSpec(stdio(), scope("project:a"));
    const first = pool.acquire(spec, () => {});
    const second = pool.acquire(spec, () => {});
    assert.equal(first.connection, second.connection);
    await first.connection.connect(false);
    assert.equal(server.openCount, 1);
    assert.equal(pool.size, 1);

    first.release();
    first.release();
    assert.equal(pool.size, 1);
    assert.equal(second.connection.status, "connected");

    second.release();
    assert.equal(pool.size, 0);
    await waitFor(() => server.liveCount === 0, "unheld connection to close");
    assert.equal(server.closeCount, 1);
  } finally {
    await pool.close();
  }
});

test("reconnectWhere reconnects only matching held connections", async () => {
  const server = new FakeMcpServer();
  const pool = new McpConnectionPool({
    clientInfo: TEST_CLIENT_INFO,
    createTransport: fakeTransports({ srv: server }),
  });
  try {
    const a = pool.acquire(resolveTransportSpec(stdio(), scope("project:a")), () => {});
    const b = pool.acquire(resolveTransportSpec(stdio(), scope("project:b")), () => {});
    await Promise.all([a.connection.connect(false), b.connection.connect(false)]);
    assert.equal(server.openCount, 2);

    await pool.reconnectWhere((spec) => spec.transport === "stdio" && spec.scope === "project:a");
    assert.equal(server.openCount, 3);
    assert.equal(server.closeCount, 1);
    assert.equal(a.connection.status, "connected");
    assert.equal(b.connection.status, "connected");
  } finally {
    await pool.close();
  }
});
