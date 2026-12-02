import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAbortableRunner,
  createKeyedAbortableRunner,
  runAbortableStream,
} from "../src/lib/useAbortableAsync.ts";

test("createAbortableRunner aborts superseded runs, guards unmount, and supports StrictMode reactivation", async () => {
  const runner = createAbortableRunner();

  let firstAborted = false;
  let releaseFirst!: () => void;
  const firstPending = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const firstRun = runner.run(async (signal) => {
    signal.addEventListener("abort", () => {
      firstAborted = true;
    });
    await firstPending;
    return "stale";
  });

  const secondRun = runner.run(async (signal, isCurrent) => {
    assert.equal(signal.aborted, false);
    assert.equal(isCurrent(), true);
    return "fresh";
  });

  assert.equal(firstAborted, true);
  releaseFirst();
  assert.equal(await firstRun, undefined);
  assert.equal(await secondRun, "fresh");

  let disposedAborted = false;
  let rejectDisposed!: (err: Error) => void;
  const thirdPending = new Promise<string>((_, reject) => {
    rejectDisposed = reject;
  });
  const thirdRun = runner.run(async (signal) => {
    signal.addEventListener("abort", () => {
      disposedAborted = true;
    });
    return thirdPending;
  });

  runner.dispose();
  assert.equal(disposedAborted, true);
  rejectDisposed(new Error("aborted"));
  assert.equal(await thirdRun, undefined);
  assert.equal(await runner.run(async () => "ignored-while-disposed"), undefined);

  runner.activate();
  assert.equal(await runner.run(async () => "after-reactivate"), "after-reactivate");

  await assert.rejects(
    runner.run(async () => {
      throw new Error("boom");
    }),
    /boom/,
  );
});

test("createKeyedAbortableRunner isolates concurrent keys and aborts per-key or all", async () => {
  const runner = createKeyedAbortableRunner();
  let abortedA = false;
  let abortedB = false;

  let releaseA!: () => void;
  let releaseB!: () => void;
  const runA1 = runner.run("a", async (signal) => {
    signal.addEventListener("abort", () => {
      abortedA = true;
    });
    await new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    return "stale-a";
  });

  const runB1 = runner.run("b", async (signal) => {
    signal.addEventListener("abort", () => {
      abortedB = true;
    });
    await new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    return "fresh-b";
  });

  const runA2 = runner.run("a", async () => "fresh-a");
  assert.equal(abortedA, true);
  assert.equal(abortedB, false);

  releaseA();
  releaseB();
  assert.equal(await runA1, undefined);
  assert.equal(await runA2, "fresh-a");
  assert.equal(await runB1, "fresh-b");

  runner.dispose();
  assert.equal(await runner.run("c", async () => "ignored"), undefined);
  runner.activate();
  assert.equal(await runner.run("c", async () => "ok"), "ok");
});

test("runAbortableStream inherits StrictMode mounted guard and aborts cleanly", async () => {
  const runner = createAbortableRunner();
  const seen: string[] = [];
  let ended = false;

  await runAbortableStream(runner, {
    open: async () => ({
      async *[Symbol.asyncIterator]() {
        yield "one";
        yield "two";
      },
    }),
    onEvent: (ev) => {
      seen.push(ev);
    },
    onEnd: () => {
      ended = true;
    },
  });

  assert.deepEqual(seen, ["one", "two"]);
  assert.equal(ended, true);

  runner.dispose();
  const afterDispose: string[] = [];
  await runAbortableStream(runner, {
    open: async () => ({
      async *[Symbol.asyncIterator]() {
        yield "ignored";
      },
    }),
    onEvent: (ev) => {
      afterDispose.push(ev);
    },
  });
  assert.deepEqual(afterDispose, []);
});
