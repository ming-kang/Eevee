import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationWatch } from "@earendil-works/pi-durable";
import type { Engine } from "../src/engine.ts";
import { createSseStreamHandlers } from "../src/http-sse.ts";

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

test("a stalled conversation writer disconnects, stops its watch, and releases its closer", async (t) => {
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  t.mock.method(res, "write", () => false);
  let queuedBytes = 0;
  Object.defineProperty(res, "writableLength", { get: () => queuedBytes });
  let stopped = false;
  let tracked = 0;
  let send: Parameters<ConversationWatch["start"]>[0] | undefined;
  const engine = {
    projects: {
      watchRouter: async () =>
        ({
          value: { entries: [] },
          start: (listener: Parameters<ConversationWatch["start"]>[0]) => {
            send = listener;
          },
          stop: async () => {
            stopped = true;
          },
          closed: new Promise(() => {}),
        }) as unknown as ConversationWatch,
    },
  } as unknown as Engine;
  const handlers = createSseStreamHandlers({
    engine,
    isClosing: () => false,
    trackCloser: () => {
      tracked += 1;
      return () => {
        tracked -= 1;
      };
    },
  });
  try {
    await handlers.handleRouterStream(req, res, "project", undefined);
    assert.equal(res.destroyed, false);
    assert.equal(tracked, 1);
    queuedBytes = 4 * 1024 * 1024;
    assert.ok(send);
    await send({ kind: "failed", error: new Error("test") }, BACKGROUND_CONTEXT);
    assert.equal(res.destroyed, true);
    assert.equal(stopped, true);
    assert.equal(tracked, 0);
  } finally {
    res.destroy();
  }
});
