import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationWatch, ConversationWindow } from "@earendil-works/pi-durable";
import type { ProjectHandle } from "@eevee/core";
import { API_PREFIX } from "@eevee/protocol";
import { ProjectBlobStore } from "../src/conversation-blobs.ts";
import type { Engine } from "../src/engine.ts";
import { createSseStreamHandlers, SSE_MAX_FRAME_BYTES } from "../src/http-sse.ts";
import { TEST_PROJECT_ID } from "./helpers.ts";

const passthroughBlobs = { project: <T>(value: T) => value };

function idleWatch(value: unknown, stop = async () => {}): ConversationWatch {
  return {
    value,
    start: () => {},
    stop,
    closed: new Promise(() => {}),
  } as unknown as ConversationWatch;
}

function captureResponse() {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const frames: string[] = [];
  Object.assign(res, {
    write: (chunk: unknown) => {
      frames.push(String(chunk));
      return true;
    },
    end: () => res,
  });
  return { req, res, frames };
}

function routerHandlers(
  watch: ProjectHandle["router"]["watch"],
  blobs = passthroughBlobs,
  trackCloser = () => () => {},
  release = () => {},
) {
  const engine = {
    projects: { conversationBlobs: () => blobs },
    acquireProject: async () => ({ handle: { router: { watch } }, release }),
  } as unknown as Engine;
  return createSseStreamHandlers({ engine, isClosing: () => false, trackCloser });
}

test("SSE disconnects and disposes when synchronous replay exceeds the pre-ready queue", () => {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const handlers = createSseStreamHandlers({
    engine: {} as Engine,
    isClosing: () => false,
    trackCloser: () => () => {},
  });
  let disposed = false;
  handlers.handleLoginStream(req, res, "provider", "session", (send) => {
    for (let i = 0; i < 300; i += 1) {
      send({ event: "auth", data: { type: "progress", message: "test" } });
    }
    return () => {
      disposed = true;
    };
  });
  assert.equal(res.destroyed, true);
  assert.equal(res.headersSent, false);
  assert.equal(disposed, true);
});

test("a throwing unsubscribe cannot hide a failed snapshot or leak the project lease", async () => {
  const { req, res } = captureResponse();
  const cleanup: string[] = [];
  const engine = {
    acquireProject: async () => ({
      handle: {
        snapshot: async () => {
          throw new Error("snapshot failed");
        },
      },
      release: () => cleanup.push("release"),
    }),
    subscribeProjectFrames: () => () => {
      cleanup.push("unsubscribe");
      throw new Error("unsubscribe failed");
    },
  } as unknown as Engine;
  const handlers = createSseStreamHandlers({
    engine,
    isClosing: () => false,
    trackCloser: () => () => {},
  });
  await assert.rejects(
    handlers.handleProjectEventsStream(req, res, TEST_PROJECT_ID),
    /snapshot failed/,
  );
  assert.equal(res.headersSent, false);
  assert.deepEqual(cleanup, ["unsubscribe", "release"]);
});

test("a stalled conversation writer disconnects, stops its watch, and releases its closer", async (t) => {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  t.mock.method(res, "write", () => false);
  let queuedBytes = 0;
  Object.defineProperty(res, "writableLength", { get: () => queuedBytes });
  let stopped = false;
  let tracked = 0;
  let send: Parameters<ConversationWatch["start"]>[0] | undefined;
  const released = Promise.withResolvers<void>();
  const handlers = routerHandlers(
    async () => ({
      ...idleWatch({ entries: [] }, async () => {
        stopped = true;
      }),
      start: (listener) => {
        send = listener;
      },
    }),
    passthroughBlobs,
    () => {
      tracked += 1;
      return () => {
        tracked -= 1;
      };
    },
    released.resolve,
  );
  try {
    await handlers.handleRouterStream(req, res, TEST_PROJECT_ID, undefined);
    assert.equal(res.destroyed, false);
    assert.equal(tracked, 1);
    queuedBytes = 4 * 1024 * 1024;
    assert.ok(send);
    await send({ kind: "failed", error: new Error("test") }, BACKGROUND_CONTEXT);
    assert.equal(res.destroyed, true);
    await released.promise;
    assert.equal(stopped, true);
    assert.equal(tracked, 0);
  } finally {
    res.destroy();
  }
});

test("an oversized conversation snapshot emits a clean reset event instead of disconnecting", async () => {
  const { req, res, frames } = captureResponse();
  let stopped = false;
  const huge = "x".repeat(SSE_MAX_FRAME_BYTES + 1);
  const handlers = routerHandlers(async () =>
    idleWatch({ before: 0, entries: [{ id: 1, text: huge }] }, async () => {
      stopped = true;
    }),
  );
  try {
    await handlers.handleRouterStream(req, res, TEST_PROJECT_ID, undefined);
    const output = frames.join("");
    assert.equal(res.destroyed, false);
    assert.doesNotMatch(output, /event: snapshot/);
    assert.match(output, /event: reset\ndata: \{"reason":"too_large"/);
    assert.equal(stopped, true);
  } finally {
    res.destroy();
  }
});

test("an oversized multi-entry snapshot reopens a bounded window that fits the frame cap", async () => {
  const { req, res, frames } = captureResponse();
  const windows: (ConversationWindow | undefined)[] = [];
  const entry = (id: number) => ({ id, text: "y".repeat(512 * 1024) });
  const handlers = routerHandlers(async (_context, window) => {
    windows.push(window);
    const count = window?.min ?? 12;
    return idleWatch({
      before: 12 - count,
      entries: Array.from({ length: count }, (_, index) => entry(12 - count + index + 1)),
    });
  });
  try {
    await handlers.handleRouterStream(req, res, TEST_PROJECT_ID, undefined);
    const snapshot = frames.find((frame) => frame.includes("\nevent: snapshot\n"));
    assert.ok(snapshot);
    assert.ok(Buffer.byteLength(snapshot) <= SSE_MAX_FRAME_BYTES);
    assert.equal(windows.length, 2);
    assert.ok((windows[1]?.min ?? 0) >= 1 && (windows[1]?.min ?? 0) < 12);
  } finally {
    res.destroy();
  }
});

test("large inline images stream as content-addressed blob references below the frame cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-blobs-"));
  const { req, res, frames } = captureResponse();
  const bytes = Buffer.alloc(3 * 1024 * 1024 + 7, 7);
  bytes.writeBigUInt64BE(0x89504e470d0a1a0an);
  const data = bytes.toString("base64");
  const blobId = createHash("sha256").update(bytes).digest("hex");
  const blobs = new ProjectBlobStore(dir, TEST_PROJECT_ID);
  const image = { type: "image", mimeType: "image/png", data };
  const value = {
    before: 0,
    entries: [{ id: 1, messages: [{ role: "user", content: [image] }] }],
  };
  const handlers = routerHandlers(async () => idleWatch(value), blobs);
  try {
    await handlers.handleRouterStream(req, res, TEST_PROJECT_ID, undefined);
    const snapshot = frames.find((frame) => frame.includes("\nevent: snapshot\n"));
    assert.ok(snapshot);
    assert.ok(Buffer.byteLength(snapshot) < 64 * 1024);
    assert.ok(
      snapshot.includes(`"blobUrl":"${API_PREFIX}/projects/${TEST_PROJECT_ID}/blobs/${blobId}"`),
    );
    assert.equal(image.data, data);
    assert.deepEqual(await readFile(join(dir, "blobs", blobId)), bytes);
    const stored = await blobs.read(blobId);
    assert.equal(stored.mimeType, "image/png");
    await assert.rejects(blobs.read("../../etc/passwd"), { status: 400 });
    await assert.rejects(blobs.read("0".repeat(64)), { status: 404 });
  } finally {
    res.destroy();
    await rm(dir, { recursive: true, force: true });
  }
});
