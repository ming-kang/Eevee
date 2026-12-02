import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpOAuthCredentialStore, mcpOAuthStoreKey } from "@eevee/mcp";
import type { McpOAuthEvent } from "@eevee/protocol";
import { EngineError } from "../src/engine-error.ts";
import { McpOAuthSessionManager } from "../src/mcp-oauth-sessions.ts";
import { KeyedSerialQueue } from "../src/serial-queue.ts";
import { KeyedSessionRegistry, type ManagedSessionEntry } from "../src/session-registry.ts";
import { BufferedSessionStream } from "../src/session-stream.ts";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForTerminal(events: readonly McpOAuthEvent[]): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!events.some((evt) => evt.type === "complete" || evt.type === "error")) {
    assert.ok(Date.now() < deadline, "timed out waiting for terminal McpOAuthEvent");
    await delay(10);
  }
}

test("BufferedSessionStream replays history, isolates subscriber errors, and clears subscribers on terminal", () => {
  const stream = new BufferedSessionStream<string>();
  stream.emit("f1");
  stream.emit("f2");

  const seenA: string[] = [];
  const unsubA = stream.subscribe((frame) => seenA.push(frame));
  assert.deepEqual(seenA, ["f1", "f2"]);

  stream.subscribe((frame) => {
    if (frame === "f3" || frame === "done") {
      throw new Error("bad subscriber");
    }
  });

  const seenB: string[] = [];
  stream.subscribe((frame) => seenB.push(frame));
  assert.deepEqual(seenB, ["f1", "f2"]);

  stream.emit("f3");
  assert.deepEqual(seenA, ["f1", "f2", "f3"]);
  assert.deepEqual(seenB, ["f1", "f2", "f3"]);

  unsubA();
  stream.complete("done");
  assert.equal(stream.terminal, true);
  assert.deepEqual(seenA, ["f1", "f2", "f3"]);
  assert.deepEqual(seenB, ["f1", "f2", "f3", "done"]);

  const seenAfter: string[] = [];
  const unsubAfter = stream.subscribe((frame) => seenAfter.push(frame));
  assert.deepEqual(seenAfter, ["f1", "f2", "f3", "done"]);
  unsubAfter();

  stream.emit("ignored");
  stream.complete("ignored-terminal");
  assert.deepEqual(stream.history, ["f1", "f2", "f3", "done"]);
});

test("BufferedSessionStream expires after retentionMs and cancels timer on cancelCleanup/dispose", async () => {
  let expiredCount = 0;
  const expiring = new BufferedSessionStream<string>({
    retentionMs: 25,
    onExpire: () => {
      expiredCount += 1;
    },
  });
  expiring.complete("done");
  await delay(80);
  assert.equal(expiredCount, 1);

  let disposedExpired = 0;
  const disposed = new BufferedSessionStream<string>({
    retentionMs: 25,
    onExpire: () => {
      disposedExpired += 1;
    },
  });
  disposed.complete("done");
  disposed.dispose();
  await delay(80);
  assert.equal(disposedExpired, 0);

  let cancelledExpired = 0;
  const cancelled = new BufferedSessionStream<string>({
    retentionMs: 25,
    onExpire: () => {
      cancelledExpired += 1;
    },
  });
  const seenOnCancel: string[] = [];
  cancelled.subscribe((frame) => seenOnCancel.push(frame));
  cancelled.cancelCleanup();
  cancelled.complete("cancelled");
  assert.deepEqual(seenOnCancel, ["cancelled"]);
  await delay(80);
  assert.equal(cancelledExpired, 0);
});

test("KeyedSerialQueue serializes same-key tasks across failures and runs distinct keys concurrently", async () => {
  const queue = new KeyedSerialQueue();
  const events: string[] = [];

  const t1 = queue.enqueue("a", async () => {
    events.push("start:a1");
    await delay(30);
    events.push("end:a1");
    return 1;
  });

  const t2 = queue.enqueue("a", async () => {
    events.push("start:a2");
    await delay(10);
    events.push("err:a2");
    throw new Error("boom");
  });

  const t3 = queue.enqueue("a", async () => {
    events.push("start:a3");
    await delay(5);
    events.push("end:a3");
    return 3;
  });

  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const slow = queue.enqueue("b", async () => {
    events.push("start:b");
    await slowGate;
    events.push("end:b");
    return "b";
  });

  const fast = queue.enqueue("c", async () => {
    events.push("fast:c");
    return "c";
  });

  assert.equal(await fast, "c");
  assert.ok(events.includes("fast:c"));
  assert.equal(events.includes("end:b"), false);

  assert.equal(await t1, 1);
  await assert.rejects(t2, /boom/);
  assert.equal(await t3, 3);
  await queue.drain("a");

  assert.deepEqual(
    events.filter((e) => e.includes(":a")),
    ["start:a1", "end:a1", "start:a2", "err:a2", "start:a3", "end:a3"],
  );

  releaseSlow();
  await queue.drainAll();
  assert.equal(await slow, "b");
  assert.equal(events.includes("end:b"), true);
});

test("KeyedSessionRegistry handles scoped lookup, retention expiry, serialized starts, cancelWhere, and close", async () => {
  type TestSession = ManagedSessionEntry<string> & {
    readonly scope: string;
    cancelled: boolean;
    finish: (frame: string) => void;
  };

  const registry = new KeyedSessionRegistry<TestSession, string>({ retentionMs: 25 });
  const events: string[] = [];

  let resolveGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    resolveGate = resolve;
  });

  const makeSession = (
    sessionId: string,
    scope: string,
    opts?: { autoComplete?: boolean },
  ): TestSession => {
    const stream = registry.createStream(() => sessionId);
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    stream.track(done);
    const entry: TestSession = {
      sessionId,
      scope,
      stream,
      cancelled: false,
      finish: (frame) => {
        stream.complete(frame);
        resolveDone();
      },
    };
    if (opts?.autoComplete) {
      entry.finish("auto");
    }
    return entry;
  };

  const s1Promise = registry.start("key-a", async () => {
    events.push("start:a1");
    await gate;
    events.push("end:a1");
    return makeSession("s1", "scope-a");
  });
  const s2Promise = registry.start("key-a", () => {
    events.push("start:a2");
    return makeSession("s2", "scope-a");
  });
  const sOther = await registry.start("key-b", () => {
    events.push("start:b");
    return makeSession("s-other", "scope-b");
  });

  assert.equal(sOther.sessionId, "s-other");
  assert.deepEqual(events, ["start:a1", "start:b"]);

  resolveGate();
  const [s1, s2] = await Promise.all([s1Promise, s2Promise]);
  assert.deepEqual(events, ["start:a1", "start:b", "end:a1", "start:a2"]);

  assert.equal(
    registry.require(
      s1.sessionId,
      (entry) => entry.scope === "scope-a",
      () => new EngineError(404, "not_found", "missing"),
    ),
    s1,
  );
  assert.throws(
    () =>
      registry.require(
        s1.sessionId,
        (entry) => entry.scope === "wrong",
        () => new EngineError(404, "custom_not_found", "wrong scope"),
      ),
    (err: unknown) => err instanceof EngineError && err.code === "custom_not_found",
  );

  const expiring = await registry.start("key-exp", () =>
    makeSession("s-exp", "scope-exp", { autoComplete: true }),
  );
  assert.equal(registry.size, 4);
  await delay(80);
  assert.throws(
    () =>
      registry.require(
        expiring.sessionId,
        () => true,
        () => new EngineError(404, "expired", "expired"),
      ),
    /expired/,
  );

  await registry.cancelWhere(
    (entry) => entry.sessionId === "s1",
    (entry) => {
      entry.cancelled = true;
      entry.finish("cancelled");
    },
  );
  assert.equal(s1.cancelled, true);
  assert.equal(s2.cancelled, false);
  assert.equal(sOther.cancelled, false);

  let enteredClosingStart!: () => void;
  const entered = new Promise<void>((resolve) => {
    enteredClosingStart = resolve;
  });
  let releaseClosingStart!: () => void;
  const closingStartGate = new Promise<void>((resolve) => {
    releaseClosingStart = resolve;
  });
  const inFlightStart = registry.start("key-c", async () => {
    enteredClosingStart();
    await closingStartGate;
    return makeSession("s-inflight", "scope-c");
  });
  await entered;
  const queuedBehindInFlight = registry.start("key-c", () => makeSession("s-queued", "scope-c"));

  const closing = registry.close((entry) => {
    entry.cancelled = true;
    entry.finish("closed");
  });
  releaseClosingStart();
  const inflight = await inFlightStart;
  await closing;

  await assert.rejects(
    queuedBehindInFlight,
    (err: unknown) =>
      err instanceof EngineError && err.status === 503 && err.code === "engine_closed",
  );
  assert.equal(s2.cancelled, true);
  assert.equal(sOther.cancelled, true);
  assert.equal(inflight.cancelled, true);
  assert.equal(registry.size, 0);
  assert.equal(registry.closed, true);

  await assert.rejects(
    registry.start("key-d", () => makeSession("s-after", "scope-d")),
    (err: unknown) =>
      err instanceof EngineError && err.status === 503 && err.code === "engine_closed",
  );
});

test("McpOAuthSessionManager waits for onComplete before completing stream or starting re-login", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-mcp-oauth-mgr-"));
  const manager = new McpOAuthSessionManager();
  let baseUrl = "";
  let savedChallenge = "";
  let savedRedirect = "";
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", baseUrl);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      res.end(JSON.stringify({ resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl] }));
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/register") {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { redirect_uris?: string[] };
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            client_id: "c1",
            redirect_uris: parsed.redirect_uris ?? [],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        );
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      savedRedirect = url.searchParams.get("redirect_uri") ?? "";
      savedChallenge = url.searchParams.get("code_challenge") ?? "";
      const target = new URL(savedRedirect);
      target.searchParams.set("code", "code-1");
      target.searchParams.set("state", url.searchParams.get("state") ?? "");
      target.searchParams.set("iss", baseUrl);
      res.writeHead(302, { location: target.href });
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      void savedChallenge;
      res.end(
        JSON.stringify({
          access_token: "access-token",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "ref-2",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");
  baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const store = new McpOAuthCredentialStore(dir);
    const serverUrl = `${baseUrl}/mcp`;

    const timeline: string[] = [];
    let enteredOnComplete!: () => void;
    const onCompleteEntered = new Promise<void>((resolve) => {
      enteredOnComplete = resolve;
    });
    let releaseOnComplete!: () => void;
    const onCompleteGate = new Promise<void>((resolve) => {
      releaseOnComplete = resolve;
    });

    const first = await manager.start({
      storeKey: mcpOAuthStoreKey("srv", serverUrl),
      serverName: "srv",
      serverUrl,
      store,
      onComplete: async () => {
        timeline.push("onComplete:1:start");
        enteredOnComplete();
        await onCompleteGate;
        timeline.push("onComplete:1:end");
      },
    });

    const firstEvents: McpOAuthEvent[] = [];
    manager.subscribe(mcpOAuthStoreKey("srv", serverUrl), first.sessionId, (evt) => {
      firstEvents.push(evt);
      timeline.push(`event:1:${evt.type}`);
      if (evt.type === "auth_url") {
        void fetch(evt.url, { redirect: "follow" });
      }
    });

    await onCompleteEntered;
    assert.equal(
      firstEvents.some((evt) => evt.type === "complete"),
      false,
    );

    const secondPromise = manager.start({
      storeKey: mcpOAuthStoreKey("srv", serverUrl),
      serverName: "srv",
      serverUrl,
      store,
      beforeStart: () => timeline.push("beforeStart:2"),
      onComplete: async () => {
        timeline.push("onComplete:2");
      },
    });

    await delay(20);
    assert.equal(timeline.includes("beforeStart:2"), false);

    releaseOnComplete();
    const second = await secondPromise;
    assert.notEqual(second.sessionId, first.sessionId);
    assert.equal(firstEvents.at(-1)?.type, "complete");
    const idxStart = timeline.indexOf("onComplete:1:start");
    const idxEnd = timeline.indexOf("onComplete:1:end");
    const idxComplete = timeline.indexOf("event:1:complete");
    const idxBefore2 = timeline.indexOf("beforeStart:2");
    assert.ok(idxStart >= 0 && idxStart < idxEnd);
    assert.ok(idxEnd < idxComplete);
    assert.ok(idxComplete < idxBefore2);

    const secondEvents: McpOAuthEvent[] = [];
    manager.subscribe(mcpOAuthStoreKey("srv", serverUrl), second.sessionId, (evt) =>
      secondEvents.push(evt),
    );
    await waitForTerminal(secondEvents);
    assert.deepEqual(secondEvents, [
      { type: "progress", message: "Reconnecting MCP server..." },
      { type: "complete" },
    ]);

    await store.remove("srv", serverUrl);
    const cancelledSess = await manager.start({
      storeKey: mcpOAuthStoreKey("srv", serverUrl),
      serverName: "srv",
      serverUrl,
      store,
      onComplete: async () => {
        timeline.push("onComplete:cancelled");
      },
    });
    const cancelledEvents: McpOAuthEvent[] = [];
    manager.subscribe(mcpOAuthStoreKey("srv", serverUrl), cancelledSess.sessionId, (evt) => {
      cancelledEvents.push(evt);
      if (evt.type === "auth_url") {
        manager.cancel(mcpOAuthStoreKey("srv", serverUrl), cancelledSess.sessionId);
      }
    });
    await waitForTerminal(cancelledEvents);
    assert.deepEqual(cancelledEvents.at(-1), {
      type: "error",
      code: "login_cancelled",
      message: "Sign-in cancelled",
    });
    assert.equal(timeline.includes("onComplete:cancelled"), false);

    let releaseCancelDuringComplete!: () => void;
    const cancelDuringGate = new Promise<void>((resolve) => {
      releaseCancelDuringComplete = resolve;
    });
    let enteredThirdComplete!: () => void;
    const thirdEntered = new Promise<void>((resolve) => {
      enteredThirdComplete = resolve;
    });
    const third = await manager.start({
      storeKey: mcpOAuthStoreKey("srv", serverUrl),
      serverName: "srv",
      serverUrl,
      store,
      onComplete: async () => {
        enteredThirdComplete();
        await cancelDuringGate;
      },
    });
    const thirdEvents: McpOAuthEvent[] = [];
    manager.subscribe(mcpOAuthStoreKey("srv", serverUrl), third.sessionId, (evt) => {
      thirdEvents.push(evt);
      if (evt.type === "auth_url") {
        void fetch(evt.url, { redirect: "follow" });
      }
    });
    await thirdEntered;
    manager.cancel(mcpOAuthStoreKey("srv", serverUrl), third.sessionId);
    releaseCancelDuringComplete();
    await waitForTerminal(thirdEvents);
    assert.deepEqual(thirdEvents.at(-1), { type: "complete" });
  } finally {
    await manager.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("McpOAuthSessionManager emits error when credentials are missing or onComplete reconnect fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-mcp-oauth-gate-"));
  const manager = new McpOAuthSessionManager();
  let baseUrl = "";
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", baseUrl);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      res.end(JSON.stringify({ resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl] }));
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/register") {
      let body = "";
      req.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsed = JSON.parse(body) as { redirect_uris?: string[] };
        res.statusCode = 201;
        res.end(
          JSON.stringify({
            client_id: "c1",
            redirect_uris: parsed.redirect_uris ?? [],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        );
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/authorize") {
      const target = new URL(url.searchParams.get("redirect_uri") ?? "");
      target.searchParams.set("code", "code-1");
      target.searchParams.set("state", url.searchParams.get("state") ?? "");
      target.searchParams.set("iss", baseUrl);
      res.writeHead(302, { location: target.href });
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/token") {
      res.end(
        JSON.stringify({
          access_token: "access-token",
          token_type: "Bearer",
          expires_in: 3600,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");
  baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const serverUrl = `${baseUrl}/mcp`;

    const missingStore = new McpOAuthCredentialStore(dir);
    missingStore.hasTokens = async () => false;
    let onCompleteCalled = false;
    const s1 = await manager.start({
      storeKey: mcpOAuthStoreKey("srv-missing", serverUrl),
      serverName: "srv-missing",
      serverUrl,
      store: missingStore,
      onComplete: async () => {
        onCompleteCalled = true;
      },
    });
    const events1: McpOAuthEvent[] = [];
    manager.subscribe(mcpOAuthStoreKey("srv-missing", serverUrl), s1.sessionId, (evt) => {
      events1.push(evt);
      if (evt.type === "auth_url") void fetch(evt.url, { redirect: "follow" });
    });
    await waitForTerminal(events1);
    assert.equal(onCompleteCalled, false);
    const last1 = events1.at(-1);
    assert.equal(last1?.type, "error");
    if (last1?.type === "error") {
      assert.equal(last1.code, "oauth_credentials_missing");
    }

    const realStore = new McpOAuthCredentialStore(dir);
    const s2 = await manager.start({
      storeKey: mcpOAuthStoreKey("srv-fail", serverUrl),
      serverName: "srv-fail",
      serverUrl,
      store: realStore,
      onComplete: async () => {
        throw new EngineError(502, "mcp_reconnect_failed", "MCP server stayed auth_required");
      },
    });
    const events2: McpOAuthEvent[] = [];
    manager.subscribe(mcpOAuthStoreKey("srv-fail", serverUrl), s2.sessionId, (evt) => {
      events2.push(evt);
      if (evt.type === "auth_url") void fetch(evt.url, { redirect: "follow" });
    });
    await waitForTerminal(events2);
    assert.ok(
      events2.some(
        (evt) => evt.type === "progress" && evt.message === "Reconnecting MCP server...",
      ),
    );
    const last2 = events2.at(-1);
    assert.equal(last2?.type, "error");
    if (last2?.type === "error") {
      assert.equal(last2.code, "mcp_reconnect_failed");
    }
  } finally {
    await manager.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
