import assert from "node:assert/strict";
import { test } from "node:test";
import { createEeveeClient, isApiError } from "../src/client.ts";
import { ProjectId } from "../src/ids.ts";
import { serveFrames } from "./fake-web-socket.ts";

const projectId = ProjectId.parse("p-f47ac10b-58cc-4372-a567-000000000001");
const frame = (event: string, data: unknown) => ({ event, data });

const globalState = (status: string) => ({
  servers: {},
  status: [{ name: "demo", status, enabled: true, toolCount: 0 }],
});

test("mcp().streamState parses state frames and stops cleanly on the end frame", async (t) => {
  const live = serveFrames(t, () => [
    frame("state", globalState("connecting")),
    frame("state", globalState("connected")),
    frame("end", { reason: "closed" }),
    frame("state", globalState("failed")),
  ]);
  const client = createEeveeClient({ baseUrl: "http://localhost:4310" });
  const states = [];
  for await (const state of client.mcp().streamState()) states.push(state);

  assert.deepEqual(
    states.map((state) => state.status[0]?.status),
    ["connecting", "connected"],
  );
  assert.deepEqual(live.opened, ["http://localhost:4310/api/mcp/state/stream"]);
  assert.equal(live.openCount(), 0);
});

test("mcp(projectId).streamState uses the project stream URL and schema", async (t) => {
  const live = serveFrames(t, () => [
    frame("state", {
      globalServers: {},
      projectServers: {},
      effectiveServers: {},
      status: [{ name: "proj", status: "connected", enabled: true, toolCount: 1 }],
    }),
    frame("end", { reason: "closed" }),
  ]);
  const client = createEeveeClient({ baseUrl: "http://localhost:4310" });
  const states = [];
  for await (const state of client.mcp(projectId).streamState()) states.push(state);

  assert.equal(states.length, 1);
  assert.equal(states[0]?.status[0]?.name, "proj");
  assert.deepEqual(live.opened, [
    `http://localhost:4310/api/projects/${projectId}/mcp/state/stream`,
  ]);
});

test("streamState rejects invalid state payloads and stream error frames", async (t) => {
  serveFrames(t, () => [frame("state", { servers: {} })]);
  const invalid = createEeveeClient({ baseUrl: "http://localhost:4311" });
  await assert.rejects(invalid.mcp().streamState().next(), /Invalid mcp state/);

  serveFrames(t, () => [
    { status: 404, error: { code: "project_not_found", message: "Unknown project" } },
  ]);
  await assert.rejects(
    invalid.mcp(projectId).streamState().next(),
    (error: unknown) => isApiError(error, "project_not_found") && error.status === 404,
  );
});

test("streamState stops iterating and closes the socket when aborted", async (t) => {
  let closed = 0;
  class AbortFakeWebSocket {
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { wasClean: boolean }) => void;
    #closed = false;

    constructor() {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify(frame("state", globalState("connected"))),
        });
      });
    }

    close() {
      if (this.#closed) return;
      this.#closed = true;
      closed += 1;
      this.onclose?.({ wasClean: true });
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = AbortFakeWebSocket as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });

  const controller = new AbortController();
  const iterator = createEeveeClient({ baseUrl: "http://localhost:4312" })
    .mcp()
    .streamState({ signal: controller.signal })
    [Symbol.asyncIterator]();

  const first = await iterator.next();
  assert.equal(first.value?.status[0]?.status, "connected");
  const pending = iterator.next();
  controller.abort();
  assert.deepEqual(await pending, { value: undefined, done: true });
  assert.equal(closed, 1);
});
