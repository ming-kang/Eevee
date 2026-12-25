import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { test } from "node:test";
import type { McpStateResponse, ProjectMcpStateResponse } from "@eevee/protocol";
import { createEeveeClient } from "@eevee/protocol/client";
import type { Engine } from "../src/engine.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { TEST_PROJECT_ID, waitFor } from "./helpers.ts";

function snapshot(status: "connecting" | "connected"): McpStateResponse {
  return {
    servers: {},
    status: [{ name: "demo", status, enabled: true, toolCount: status === "connected" ? 3 : 0 }],
  };
}

function fakeHandle(initial: McpStateResponse | ProjectMcpStateResponse) {
  let current = initial;
  const listeners = new Set<() => void>();
  let unsubscribed = 0;
  return {
    listeners,
    unsubscribedCount: () => unsubscribed,
    getState: () => current,
    set(next: McpStateResponse | ProjectMcpStateResponse) {
      current = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        unsubscribed += 1;
      };
    },
  };
}

async function serve(t: TestContext, engine: object) {
  const server = await startEngineHttpServer(engine as Engine, {
    port: 0,
    webDistDir: false,
  });
  t.after(() => server.close());
  return { server, client: createEeveeClient({ baseUrl: server.url }) };
}

test("global MCP state stream pushes the initial snapshot and subsequent updates without polling", async (t) => {
  const handle = fakeHandle(snapshot("connecting"));
  const { client } = await serve(t, { mcp: () => handle });

  const iterator = client.mcp().streamState()[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(first.value?.status[0]?.status, "connecting");
  assert.equal(handle.listeners.size, 1);

  handle.set(snapshot("connected"));
  const second = await iterator.next();
  assert.equal(second.value?.status[0]?.status, "connected");
  assert.equal(second.value?.status[0]?.toolCount, 3);

  await iterator.return(undefined);
  await waitFor(() => handle.listeners.size === 0, "MCP state subscription released");
  assert.equal(handle.unsubscribedCount(), 1);
});

test("project MCP state stream uses the project handle and releases on socket close", async (t) => {
  const globalHandle = fakeHandle(snapshot("connected"));
  const projectHandle = fakeHandle({
    globalServers: {},
    projectServers: {},
    effectiveServers: {},
    status: [{ name: "proj", status: "connecting", enabled: true, toolCount: 0 }],
  } satisfies ProjectMcpStateResponse);
  const requested: (string | undefined)[] = [];
  const { client } = await serve(t, {
    mcp: (projectId?: string) => {
      requested.push(projectId);
      return projectId === undefined ? globalHandle : projectHandle;
    },
  });

  const stream = client.mcp(TEST_PROJECT_ID).streamState();
  const first = await stream.next();
  assert.equal(first.value?.status[0]?.name, "proj");
  assert.deepEqual(requested, [TEST_PROJECT_ID]);
  assert.equal(projectHandle.listeners.size, 1);
  assert.equal(globalHandle.listeners.size, 0);

  projectHandle.set({
    globalServers: {},
    projectServers: {},
    effectiveServers: {},
    status: [{ name: "proj", status: "connected", enabled: true, toolCount: 2 }],
  });
  const second = await stream.next();
  assert.equal(second.value?.status[0]?.status, "connected");

  await stream.return(undefined);
  await waitFor(() => projectHandle.listeners.size === 0, "project MCP subscription released");
  assert.equal(projectHandle.unsubscribedCount(), 1);
});
