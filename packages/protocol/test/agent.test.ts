import assert from "node:assert/strict";
import { test } from "node:test";
import { createEeveeClient } from "../src/client.ts";
import { type AgentRef, ProjectId, TicketId, WorkerId } from "../src/index.ts";
import { serveFrames } from "./fake-web-socket.ts";

const projectId = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0e02b2c3d479");
const routerRef: AgentRef = { kind: "router" };
const workerRef: AgentRef = {
  kind: "worker",
  ticketId: TicketId.from(3),
  workerId: WorkerId.from(9),
};

test("listAgentEntries uses the unchanged Router and Worker entry routes and query options", async () => {
  const requests: { url: string; signal: AbortSignal | null | undefined }[] = [];
  const client = createEeveeClient({
    baseUrl: "http://engine.test",
    fetch: async (input, init) => {
      requests.push({ url: String(input), signal: init?.signal });
      return Response.json({ entries: [], nextCursor: "next" });
    },
  });
  const controller = new AbortController();

  const page = await client.listAgentEntries(projectId, workerRef, {
    order: "descending",
    limit: 25,
    cursor: "cursor 1",
    signal: controller.signal,
  });
  await client.listAgentEntries(projectId, routerRef);

  assert.deepEqual(page, { entries: [], nextCursor: "next" });
  assert.equal(requests[0]?.signal, controller.signal);
  assert.deepEqual(
    requests.map(({ url }) => url),
    [
      `http://engine.test/api/projects/${projectId}/tickets/t-3/workers/w-9/entries?order=descending&limit=25&cursor=cursor+1`,
      `http://engine.test/api/projects/${projectId}/router/entries`,
    ],
  );
});

test("streamAgent preserves worker stream routes, cursors, events, and abort handling", async (t) => {
  const live = serveFrames(t, () => [
    {
      event: "snapshot",
      data: { view: { conversation: { id: 4 }, entries: [], docs: {} } },
    },
    { event: "end", data: { reason: "completed" } },
  ]);
  const client = createEeveeClient({ baseUrl: "http://engine.test" });

  const events = [];
  for await (const event of client.streamAgent(projectId, workerRef, {
    from: 7,
    min: 2,
    max: 30,
  })) {
    events.push(event.type);
  }

  assert.deepEqual(events, ["snapshot", "end"]);
  assert.equal(
    live.opened[0],
    `http://engine.test/api/projects/${projectId}/tickets/t-3/workers/w-9/stream?from=7&min=2&max=30`,
  );
  assert.equal(live.openCount(), 0);

  const controller = new AbortController();
  controller.abort();
  for await (const _event of client.streamAgent(projectId, routerRef, {
    signal: controller.signal,
  })) {
    assert.fail("an aborted stream must not emit events");
  }
  assert.equal(live.opened.length, 1);
});
