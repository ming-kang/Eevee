import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationWatch, ConversationWindow } from "@earendil-works/pi-durable";
import type { ProjectHandle } from "@eevee/core";
import { API_PREFIX } from "@eevee/protocol";
import {
  type ConversationStreamEvent,
  createEeveeClient,
  type LoginStreamEvent,
} from "@eevee/protocol/client";
import type { WebSocket as ServerSocket } from "ws";
import { ProjectBlobStore } from "../src/conversation-blobs.ts";
import type { Engine, LoginFrame } from "../src/engine.ts";
import { EngineError } from "../src/engine-error.ts";
import { startEngineHttpServer } from "../src/http.ts";
import { LiveStream, MAX_FRAME_BYTES } from "../src/live-stream.ts";
import { apiError, TEST_PROJECT_ID, waitFor } from "./helpers.ts";

const SUMMARIES = `${API_PREFIX}/projects/summary/stream`;

async function serve(t: TestContext, engine: object) {
  const server = await startEngineHttpServer(engine as Engine, { port: 0, webDistDir: false });
  t.after(() => server.close());
  return { server, client: createEeveeClient({ baseUrl: server.url }) };
}

function handshake(
  t: TestContext,
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number | undefined; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    });
    const settle = (status: number | undefined, socket: Socket) => {
      socket.on("error", () => {});
      t.after(() => socket.destroy());
      resolve({ status, socket });
    };
    req.on("upgrade", (res, socket) => settle(res.statusCode, socket as Socket));
    req.on("response", (res) => settle(res.statusCode, res.socket));
    req.on("error", reject);
    req.end();
  });
}

function summariesEngine() {
  const listeners = new Set<(event: object) => void>();
  return {
    listeners,
    snapshotAllSummaries: () => ({}),
    subscribeActivity: (listener: (event: object) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function idleWatch(value: unknown, stop = async () => {}): ConversationWatch {
  return {
    value,
    start: () => {},
    stop,
    closed: new Promise(() => {}),
  } as unknown as ConversationWatch;
}

function routerEngine(
  watch: (...args: Parameters<ProjectHandle["agents"]["watch"]>) => Promise<ConversationWatch>,
  blobs: object = { project: <T>(value: T) => value },
) {
  return {
    projects: { conversationBlobs: () => blobs },
    acquireProject: async () => ({ handle: { agents: { watch } }, release: () => {} }),
  };
}

async function firstRouterEvent(client: ReturnType<typeof createEeveeClient>) {
  let first: ConversationStreamEvent | undefined;
  for await (const event of client.streamAgent(TEST_PROJECT_ID, { kind: "router" })) {
    first = event;
    break;
  }
  return first;
}

const view = (entries: readonly object[], before?: number) => ({
  conversation: { id: 1 },
  before,
  entries,
  docs: {},
});
const entry = (id: number, text: string) => ({ id, conversationId: 1, kind: "pi.user", text });

test("only pages served by this Engine and local programs may open a live stream", async (t) => {
  const { server } = await serve(t, summariesEngine());
  const url = `${server.url}${SUMMARIES}`;
  const { host } = new URL(server.url);
  const status = async (headers?: Record<string, string>) => {
    const { status, socket } = await handshake(t, url, headers);
    socket.destroy();
    return status;
  };

  assert.equal(await status({ Origin: server.url }), 101);
  assert.equal(await status(), 101, "browsers always send Origin, so no Origin means no web page");

  assert.equal(await status({ Origin: "https://other.example" }), 403);
  assert.equal(await status({ Origin: "http://127.0.0.1:1" }), 403);
  assert.equal(await status({ Origin: "null" }), 403);
  assert.equal(await status({ Host: "other.example" }), 403);
  assert.equal(await status({ Host: "other.example", Origin: "http://other.example" }), 403);
  assert.equal(await status({ Host: host.replace("127.0.0.1", "localhost") }), 403);
});

test("a stream that cannot open reports the same API error as a request", async (t) => {
  const { server, client } = await serve(t, {
    acquireProject: async () => {
      throw new EngineError("project_not_found", "Unknown project");
    },
  });
  await assert.rejects(
    client.streamProjectEvents(TEST_PROJECT_ID).next(),
    apiError(404, "project_not_found"),
  );
  const socket = new WebSocket(`${server.url}${API_PREFIX}/nowhere`);
  const { data } = await new Promise<MessageEvent>((resolve) => {
    socket.onmessage = resolve;
  });
  assert.equal(JSON.parse(String(data)).error.code, "route_not_found");
});

test("a client that sends anything is disconnected", async (t) => {
  const engine = summariesEngine();
  const { server } = await serve(t, engine);
  for (const message of ["hello", "x".repeat(64 * 1024)]) {
    const socket = new WebSocket(`${server.url}${SUMMARIES}`);
    const closed = new Promise((resolve) => {
      socket.onclose = resolve;
    });
    await new Promise((resolve) => {
      socket.onmessage = resolve;
    });
    socket.send(message);
    await closed;
    await waitFor(() => engine.listeners.size === 0, "subscription released");
  }
});

test("a client that stops reading is disconnected once its backlog is full", async (t) => {
  const engine = summariesEngine();
  const { server } = await serve(t, engine);
  const { socket } = await handshake(t, `${server.url}${SUMMARIES}`);
  socket.pause();
  await waitFor(() => engine.listeners.size === 1, "subscribed");
  const summary = "x".repeat(1024 * 1024);
  let sent = 0;
  while (engine.listeners.size > 0 && sent < 200) {
    for (const listen of engine.listeners) listen({ type: "summary", projectId: "p", summary });
    sent += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(sent < 200, `disconnected after ${sent} MiB`);
});

test("a connection that stops answering pings is dropped, and a close is never waited on forever", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const open = () => {
    const calls: string[] = [];
    const record = (name: string) => () => calls.push(name);
    const socket = Object.assign(new EventEmitter(), {
      bufferedAmount: 0,
      send: record("send"),
      ping: record("ping"),
      close: record("close"),
      terminate: record("terminate"),
    });
    return { calls, socket, stream: new LiveStream(socket as unknown as ServerSocket) };
  };
  const silent = open();
  t.mock.timers.tick(20_000);
  silent.socket.emit("pong");
  t.mock.timers.tick(20_000);
  assert.deepEqual(silent.calls, ["ping", "ping"]);
  assert.equal(silent.stream.ended, false);
  t.mock.timers.tick(20_000);
  assert.equal(silent.calls[2], "terminate");
  assert.equal(silent.stream.ended, true);

  const closing = open();
  await closing.stream.shutdown();
  assert.deepEqual(closing.calls, ["send", "close"]);
  t.mock.timers.tick(5_000);
  assert.deepEqual(closing.calls, ["send", "close", "terminate"]);
});

test("shutdown mid-message never appends a terminal event to a partial text frame", async () => {
  const writes: { bytes: number; fin: boolean }[] = [];
  const drain = Promise.withResolvers<void>();
  let terminated = false;
  const socket = Object.assign(new EventEmitter(), {
    send: (payload: Buffer, options: { fin: boolean }, done: () => void) => {
      writes.push({ bytes: payload.length, fin: options.fin });
      void drain.promise.then(done);
    },
    terminate: () => {
      terminated = true;
      drain.resolve();
    },
  });
  const stream = new LiveStream(socket as unknown as ServerSocket);
  const sending = stream.sendAndDrain("patch", "x".repeat(MAX_FRAME_BYTES));
  await stream.shutdown();
  await sending;
  assert.equal(terminated, true);
  assert.deepEqual(writes, [{ bytes: MAX_FRAME_BYTES, fin: false }]);
});

test("closing the Engine tells every open stream and releases it", async (t) => {
  const summaries = summariesEngine();
  let unsubscribed = false;
  const { server, client } = await serve(t, {
    ...summaries,
    providers: {
      subscribeLogin: (_provider: string, _session: string, send: (frame: LoginFrame) => void) => {
        send({ event: "auth", data: { type: "progress", message: "waiting" } });
        return () => {
          unsubscribed = true;
        };
      },
    },
  });
  const activity = client.streamProjectSummaries();
  const login = client.streamLoginSession("provider", "session");
  await Promise.all([activity.next(), login.next()]);
  const ended = Promise.all([activity.next(), login.next()]);
  await server.close();
  const [summary, failure] = await ended;
  assert.deepEqual(summary.value, { type: "end", reason: "closed" });
  const event: LoginStreamEvent = failure.value;
  assert.ok(event.type === "error" && event.error.code === "engine_closed");
  assert.equal(summaries.listeners.size, 0);
  assert.equal(unsubscribed, true);
});

test("a throwing unsubscribe still releases the project lease", async (t) => {
  const cleanup: string[] = [];
  let subscribed = false;
  const { server } = await serve(t, {
    subscribeActivity: () => () => {},
    acquireProject: async () => ({
      handle: {
        subscribe: () => {
          subscribed = true;
          return () => {
            cleanup.push("unsubscribe");
            throw new Error("unsubscribe failed");
          };
        },
        harness: { closed: new Promise(() => {}) },
      },
      release: () => cleanup.push("release"),
    }),
  });
  const socket = new WebSocket(`${server.url}${API_PREFIX}/projects/${TEST_PROJECT_ID}/events`);
  await waitFor(() => subscribed, "subscribed");
  socket.close();
  await waitFor(() => cleanup.length === 2, "cleanup");
  assert.deepEqual(cleanup, ["unsubscribe", "release"]);
});

test("a project state stream subscription failure fails the stream without leaking the lease", async (t) => {
  const cleanup: string[] = [];
  const { client } = await serve(t, {
    subscribeActivity: () => () => {},
    acquireProject: async () => ({
      handle: {
        subscribe: () => {
          throw new Error("snapshot failed");
        },
        harness: { closed: new Promise(() => {}) },
      },
      release: () => cleanup.push("release"),
    }),
  });
  await assert.rejects(
    client.streamProjectEvents(TEST_PROJECT_ID).next(),
    (error: unknown) =>
      apiError(500, "internal_error")(error) && /snapshot failed/.test(`${error}`),
  );
  await waitFor(() => cleanup.length === 1, "cleanup");
  assert.deepEqual(cleanup, ["release"]);
});

test("a conversation that fits sends the initial window with one serialization", async (t) => {
  let encodes = 0;
  const first = {
    toJSON() {
      encodes++;
      return entry(1, "First");
    },
  };
  const { client } = await serve(
    t,
    routerEngine(async () => idleWatch(view([first, entry(2, "Next")]))),
  );
  const snapshot = await firstRouterEvent(client);
  assert.ok(snapshot?.type === "snapshot");
  assert.deepEqual(
    snapshot.view.entries.map(({ id }) => id),
    [1, 2],
  );
  assert.equal(encodes, 1);
});

test("the snapshot envelope counts toward the conversation frame cap", async (t) => {
  const latest = entry(2, "最新");
  const older = entry(1, "");
  const full = view([older, latest]);
  older.text = "x".repeat(MAX_FRAME_BYTES - Buffer.byteLength(JSON.stringify({ view: full })));
  const { client } = await serve(
    t,
    routerEngine(async (_, window) => idleWatch(window ? view([latest], 1) : full)),
  );
  const first = await firstRouterEvent(client);
  assert.ok(first?.type === "snapshot");
  assert.deepEqual(
    first.view.entries.map(({ id }) => id),
    [2],
  );
  assert.equal(first.view.before, 1);
});

test("reconnecting restores a large input and its model content without resetting", async (t) => {
  const text = "文🙂".repeat(700_000);
  const input = {
    id: 1,
    conversationId: 1,
    kind: "eevee.input",
    data: { text },
    model: [{ role: "user", content: [{ type: "text", text }] }],
  };
  let stopped = 0;
  const { client } = await serve(
    t,
    routerEngine(async () =>
      idleWatch(view([input]), async () => {
        stopped++;
      }),
    ),
  );
  for (let i = 0; i < 2; i++) {
    const first = await firstRouterEvent(client);
    assert.ok(first?.type === "snapshot");
    assert.deepEqual(first.view.entries, [input]);
  }
  await waitFor(() => stopped === 2, "watches stopped");
});

test("an oversized multi-entry snapshot reopens a smaller window that fits the frame cap", async (t) => {
  const windows: (ConversationWindow | undefined)[] = [];
  let stopped = 0;
  const { client } = await serve(
    t,
    routerEngine(async (ref, window) => {
      assert.deepEqual(ref, { kind: "router" });
      windows.push(window);
      const count = window?.min ?? 12;
      const entries = Array.from({ length: count }, (_, index) =>
        entry(12 - count + index + 1, "y".repeat(512 * 1024)),
      );
      return idleWatch(view(entries, 12 - count), async () => {
        stopped += 1;
      });
    }),
  );
  const first = await firstRouterEvent(client);
  assert.ok(first?.type === "snapshot");
  assert.ok(Buffer.byteLength(JSON.stringify(first.view)) <= MAX_FRAME_BYTES);
  assert.equal(first.view.entries.at(-1)?.id, 12);
  assert.equal(windows.length, 2);
  const min = windows[1]?.min ?? 0;
  assert.ok(min >= 1 && min < 12, `min ${min}`);
  await waitFor(() => stopped === 2, "both watches stopped");
});

test("conversation patches drain over a real WebSocket and keep streaming across multiple frames", async (t) => {
  let deliver: ((tick: number) => Promise<void>) | undefined;
  const watch = {
    value: view([entry(1, "one")]),
    start: (listener: (call: unknown, context: unknown) => Promise<void>) => {
      deliver = (tick) =>
        listener(
          {
            kind: "value",
            value: { ...view([entry(1, "one")], 0), docs: { tick } },
            ops: [["s", ["docs"], { tick }]],
            retired: false,
          },
          BACKGROUND_CONTEXT,
        );
    },
    stop: async () => {},
    closed: new Promise(() => {}),
  } as unknown as ConversationWatch;
  const { client } = await serve(
    t,
    routerEngine(async () => watch),
  );
  const events = client.streamAgent(TEST_PROJECT_ID, { kind: "router" })[Symbol.asyncIterator]();
  const first = await events.next();
  assert.equal(first.value?.type, "snapshot");
  assert.ok(deliver);
  await deliver(1);
  const second = await events.next();
  assert.ok(second.value?.type === "patch");
  await deliver(2);
  const third = await events.next();
  assert.ok(third.value?.type === "patch");
  assert.deepEqual((third.value.view as { docs: unknown }).docs, { tick: 2 });
  await events.return(undefined);
});

test("large inline images stream as content-addressed blob references below the frame cap", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-blobs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 7);
  bytes.writeBigUInt64BE(0x89504e470d0a1a0an);
  const data = bytes.toString("base64");
  const blobId = createHash("sha256").update(bytes).digest("hex");
  const blobs = new ProjectBlobStore(dir, TEST_PROJECT_ID);
  const image = { type: "image", mimeType: "image/png", data };
  const value = view([
    { id: 1, conversationId: 1, kind: "pi.user", messages: [{ role: "user", content: [image] }] },
  ]);
  const { client } = await serve(
    t,
    routerEngine(async () => idleWatch(value), blobs),
  );
  const snapshot = JSON.stringify(await firstRouterEvent(client));
  assert.ok(Buffer.byteLength(snapshot) < 64 * 1024);
  assert.ok(
    snapshot.includes(`"blobUrl":"${API_PREFIX}/projects/${TEST_PROJECT_ID}/blobs/${blobId}"`),
  );
  assert.equal(image.data, data);
  assert.deepEqual(await readFile(join(dir, "blobs", blobId)), bytes);
  assert.equal((await blobs.read(blobId)).mimeType, "image/png");
  await assert.rejects(blobs.read("../../etc/passwd"), { status: 400 });
  await assert.rejects(blobs.read("0".repeat(64)), { status: 404 });
});
