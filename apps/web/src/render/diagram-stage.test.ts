import assert from "node:assert/strict";
import test from "node:test";
import { createDiagramDrawer, type DiagramStage, randomNonce } from "./diagram-stage.ts";

type PostedMessage = { source: string; dark: boolean; library?: string; port?: MessagePort };

function makeHarness(behavior?: (message: PostedMessage, reply: (data: unknown) => void) => void) {
  const stages: { messages: PostedMessage[]; disposed: boolean; nonce: string }[] = [];
  const libraryCalls: number[] = [];
  const drawer = createDiagramDrawer({
    idleMs: 30,
    loadLibrary: async () => {
      libraryCalls.push(1);
      return "library-code";
    },
    openStage(nonce) {
      const entry = { messages: [] as PostedMessage[], disposed: false, nonce };
      stages.push(entry);
      const stage: DiagramStage = {
        ready: Promise.resolve(),
        post(data, port) {
          entry.messages.push({ ...data, port });
          const reply = (value: unknown) => {
            port.postMessage(value);
            port.close();
          };
          if (behavior) behavior(data, reply);
          else queueMicrotask(() => reply(new Blob(["png"], { type: "image/png" })));
        },
        dispose() {
          entry.disposed = true;
        },
      };
      return stage;
    },
  });
  return { drawer, stages, libraryCalls };
}

test("nonce generation works without secure-context randomUUID", () => {
  const original = crypto.randomUUID;
  Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
  try {
    const a = randomNonce();
    const b = randomNonce();
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.match(b, /^[0-9a-f]{32}$/);
    assert.notEqual(a, b);
  } finally {
    Object.defineProperty(crypto, "randomUUID", { value: original, configurable: true });
  }
});

test("drawer sends library once per live sandbox, reuses it, and enforces PNG blobs", async () => {
  let mode: "png" | "svg" | "null" = "png";
  const { drawer, stages, libraryCalls } = makeHarness((_message, reply) => {
    const value =
      mode === "png"
        ? new Blob(["png"], { type: "image/png" })
        : mode === "svg"
          ? new Blob(["<svg/>"], { type: "image/svg+xml" })
          : null;
    queueMicrotask(() => reply(value));
  });

  const first = await drawer("graph LR\nA --> B", false, new AbortController().signal);
  assert.equal(first?.type, "image/png");
  assert.equal(stages.length, 1);
  assert.equal(libraryCalls.length, 1);
  assert.equal(stages[0]?.messages[0]?.library, "library-code");
  assert.equal(stages[0]?.messages[0]?.dark, false);

  const second = await drawer("graph TD\nA --> B", true, new AbortController().signal);
  assert.ok(second);
  assert.equal(stages.length, 1, "live sandbox is reused");
  assert.equal(libraryCalls.length, 1, "library text is not resent on reuse");
  assert.equal(stages[0]?.messages[1]?.library, undefined);
  assert.equal(stages[0]?.messages[1]?.dark, true);

  mode = "svg";
  assert.equal(await drawer("graph LR\nX", false, new AbortController().signal), undefined);
  assert.equal(stages[0]?.disposed, true, "non-PNG reply disposes sandbox");

  mode = "png";
  const third = await drawer("graph LR\nY", false, new AbortController().signal);
  assert.ok(third);
  assert.equal(stages.length, 2);
  assert.equal(
    stages[1]?.messages[0]?.library,
    "library-code",
    "fresh sandbox receives library again",
  );
  assert.ok(stages.every((s) => /^[0-9a-f]{32}$/.test(s.nonce)));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(stages[1]?.disposed, true, "idle sandbox is disposed after idleMs");
});

test("failed library load releases stage and a later diagram recovers", async () => {
  let failLoad = true;
  let opened = 0;
  const drawer = createDiagramDrawer({
    idleMs: 30,
    loadLibrary: async () => {
      if (failLoad) throw new Error("network down");
      return "ok-library";
    },
    openStage: () => {
      opened += 1;
      return {
        ready: Promise.resolve(),
        post(_data, port) {
          queueMicrotask(() => {
            port.postMessage(new Blob(["ok"], { type: "image/png" }));
            port.close();
          });
        },
        dispose() {},
      };
    },
  });

  assert.equal(await drawer("graph LR\nA --> B", false, new AbortController().signal), undefined);
  failLoad = false;
  const recovered = await drawer("graph LR\nA --> B", false, new AbortController().signal);
  assert.ok(recovered instanceof Blob);
  assert.equal(opened, 2);
  await new Promise((resolve) => setTimeout(resolve, 50));
});

test("queue survives timeout and abort without losing later diagrams", async () => {
  const timedDrawer = createDiagramDrawer({
    timeoutMs: 40,
    idleMs: 30,
    loadLibrary: async () => "lib",
    openStage: () => {
      let disposed = false;
      return {
        ready: Promise.resolve(),
        post(data, port) {
          if (data.source === "hang") {
            setTimeout(() => {
              if (!disposed) port.postMessage(new Blob(["late"], { type: "image/png" }));
            }, 100);
            return;
          }
          queueMicrotask(() => {
            port.postMessage(new Blob(["png"], { type: "image/png" }));
            port.close();
          });
        },
        dispose() {
          disposed = true;
        },
      };
    },
  });
  assert.equal(await timedDrawer("hang", false, new AbortController().signal), undefined);
  assert.ok(await timedDrawer("graph LR\nA-->B", false, new AbortController().signal));

  const controller = new AbortController();
  const abortedPromise = timedDrawer("hang", false, controller.signal);
  setTimeout(() => controller.abort(), 10);
  assert.equal(await abortedPromise, undefined);
  assert.ok(await timedDrawer("graph LR\nC-->D", false, new AbortController().signal));
  await new Promise((resolve) => setTimeout(resolve, 150));
});
