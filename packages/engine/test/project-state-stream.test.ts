import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { ProjectId, type ProjectState } from "@eevee/protocol";
import { createEeveeClient } from "@eevee/protocol/client";
import type { Engine } from "../src/engine.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { LiveStream } from "../src/live-stream.ts";
import { waitFor } from "./helpers.ts";

const projectId = ProjectId.parse("p-f47ac10b-58cc-4372-a567-0000000000c1");

function stateWith(revision: number): ProjectState {
  return {
    projectId,
    seq: revision,
    router: { activity: "idle" },
    counts: {
      totalTickets: 1,
      openTickets: 1,
      runningTickets: revision > 0 ? 1 : 0,
      pendingQuestions: revision,
      totalQuestions: revision,
    },
    tickets: [],
    questions: [],
  };
}

function stateEngine() {
  const listeners = new Set<(state: ProjectState) => void>();
  const activity = new Set<(event: object) => void>();
  let closedResolve: (value: { kind: "closed" }) => void = () => {};
  const closed = new Promise<{ kind: "closed" }>((resolve) => {
    closedResolve = resolve;
  });
  let released = 0;
  const engine = {
    listeners,
    emit(state: ProjectState) {
      for (const listener of [...listeners]) listener(state);
    },
    remove() {
      for (const listener of [...activity]) listener({ type: "removed", projectId });
    },
    closeHarness() {
      closedResolve({ kind: "closed" });
    },
    released: () => released,
    snapshotAllSummaries: () => ({}),
    subscribeActivity: (listener: (event: object) => void) => {
      activity.add(listener);
      return () => activity.delete(listener);
    },
    acquireProject: async () => ({
      handle: {
        snapshot: async () => stateWith(0),
        subscribe: (listener: (state: ProjectState) => void) => {
          listeners.add(listener);
          listener(stateWith(0));
          return () => listeners.delete(listener);
        },
        harness: { closed },
      },
      release: () => {
        released++;
      },
    }),
  };
  return engine;
}

async function serve(t: TestContext, mock: ReturnType<typeof stateEngine>) {
  const server = await startEngineHttpServer(mock as unknown as Engine, {
    port: 0,
    webDistDir: false,
  });
  t.after(() => server.close());
  return createEeveeClient({ baseUrl: server.url });
}

test("project events stream pushes uniform snapshots reflecting live state changes", async (t) => {
  const mock = stateEngine();
  const client = await serve(t, mock);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const stream = client
    .streamProjectEvents(projectId, { signal: abort.signal })
    [Symbol.asyncIterator]();
  const first = await stream.next();
  assert.ok(!first.done && first.value.type === "snapshot");
  assert.equal(first.value.state.counts.pendingQuestions, 0);

  mock.emit(stateWith(3));
  const second = await stream.next();
  assert.ok(!second.done && second.value.type === "snapshot");
  assert.equal(second.value.state.counts.pendingQuestions, 3);

  mock.emit(stateWith(7));
  const third = await stream.next();
  assert.ok(!third.done && third.value.type === "snapshot");
  assert.equal(third.value.state.counts.pendingQuestions, 7);
  abort.abort();
  await stream.return(undefined);
  await waitFor(() => mock.listeners.size === 0 && mock.released() === 1, "cleaned up");
});

test("single-flight pump coalesces rapid updates under slow drain and sends the newest state", async (t) => {
  const mock = stateEngine();
  let inFlight = 0;
  let maxInFlight = 0;
  const sent: number[] = [];
  t.mock.method(
    LiveStream.prototype,
    "sendAndDrain",
    async function (this: LiveStream, event: string, data: unknown) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      sent.push((data as { state: ProjectState }).state.counts.pendingQuestions);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      this.send(event, data);
    },
  );
  const client = await serve(t, mock);
  const received: number[] = [];
  const abort = new AbortController();
  t.after(() => abort.abort());
  const pump = (async () => {
    for await (const event of client.streamProjectEvents(projectId, { signal: abort.signal })) {
      if (event.type === "snapshot") received.push(event.state.counts.pendingQuestions);
    }
  })();
  await waitFor(() => received.length === 1, "initial snapshot received");
  for (let i = 1; i <= 30; i++) mock.emit(stateWith(i));
  await waitFor(() => received.at(-1) === 30, "latest snapshot received");
  assert.equal(maxInFlight, 1);
  assert.ok(sent.length < 31, `coalesced ${sent.length} of 31 frames`);
  assert.deepEqual(sent, received);
  abort.abort();
  await pump;
  await waitFor(() => mock.listeners.size === 0 && mock.released() === 1, "cleaned up");
});

test("project removal and harness close both end the project stream and release the lease", async (t) => {
  const removedMock = stateEngine();
  const client = await serve(t, removedMock);
  const removedEvents: string[] = [];
  const pump = (async () => {
    for await (const event of client.streamProjectEvents(projectId)) {
      removedEvents.push(event.type);
    }
  })();
  await waitFor(() => removedEvents.length === 1, "initial snapshot");
  removedMock.remove();
  await pump;
  assert.deepEqual(removedEvents, ["snapshot", "removed"]);
  assert.equal(removedMock.listeners.size, 0);
  assert.equal(removedMock.released(), 1);

  const closedMock = stateEngine();
  const client2 = await serve(t, closedMock);
  const reasons: string[] = [];
  const pump2 = (async () => {
    for await (const event of client2.streamProjectEvents(projectId)) {
      reasons.push(event.type === "end" ? event.reason : event.type);
    }
  })();
  await waitFor(() => reasons.length === 1, "initial snapshot");
  closedMock.closeHarness();
  await pump2;
  assert.deepEqual(reasons, ["snapshot", "closed"]);
  assert.equal(closedMock.released(), 1);
});
