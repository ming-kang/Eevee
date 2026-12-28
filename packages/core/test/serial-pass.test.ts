import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineDoc,
  Harness,
  ReadOnlySession,
  SessionFailed,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { AgentScheduleDoc } from "../src/docs.ts";
import { RunScheduler } from "../src/run-scheduler.ts";
import { DocumentPass, type DurablePassOptions, SerialPass } from "../src/serial-pass.ts";

const LocalQueueDoc = defineDoc<{ items: number[] }>({
  kind: "eevee.test-serial-local-queue",
  version: 1,
  scope: "session",
  initial: () => ({ items: [] }),
  checkpointWhen: () => true,
});

class LocalFeedPass extends DocumentPass {
  constructor(harness: Harness, options: DurablePassOptions = {}) {
    super(harness, options, (change) => change.record.kind === LocalQueueDoc.definition.kind);
  }

  protected override async run(): Promise<void> {
    await this.harness.snapshot(LocalQueueDoc, this.context);
  }
}

const CTX = BACKGROUND_CONTEXT;
const compaction = { models: createModels };

async function openHarness(storage = new MemoryStorage()): Promise<Harness> {
  return Harness.open(storage, { models: createModels(), registry: createRegistry() }, CTX);
}

function interceptSnapshot(
  harness: Harness,
  intercept: (args: unknown[], next: () => Promise<unknown>) => Promise<unknown>,
): void {
  const original = harness.snapshot.bind(harness) as (...args: unknown[]) => Promise<unknown>;
  harness.snapshot = ((...args: unknown[]) =>
    intercept(args, () => original(...args))) as Harness["snapshot"];
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

test("SerialPass.request inside observeCommits defers Session API calls until advance returns", async (t) => {
  const harness = await openHarness();
  t.after(() => harness.close(CTX));

  let inAdvance = false;
  let calledDuringAdvance = false;
  let snapshotCalls = 0;
  interceptSnapshot(harness, (_args, next) => {
    snapshotCalls += 1;
    if (inAdvance) calledDuringAdvance = true;
    return next();
  });

  const pass = new SerialPass(async () => {
    await harness.snapshot(AgentScheduleDoc, CTX);
  });
  t.after(() => pass.close());

  const observed = Promise.withResolvers<void>();
  const observation = harness.observeCommits({
    advance: () => {
      inAdvance = true;
      try {
        pass.request();
      } finally {
        inAdvance = false;
      }
      observed.resolve();
    },
    end: () => undefined,
  });
  t.after(() => observation.detach());

  await harness.commit(async (tx) => {
    await tx.doc(AgentScheduleDoc);
  }, CTX);

  await observed.promise;
  await pass.idle();

  assert.ok(snapshotCalls > 0);
  assert.equal(
    calledDuringAdvance,
    false,
    "SerialPass must not call harness.snapshot before observeCommits.advance returns",
  );
});

test("DocumentPass and RunScheduler never call Session APIs synchronously inside observeCommits.advance", async (t) => {
  const storage = new MemoryStorage();
  const harness = await openHarness(storage);
  t.after(() => harness.close(CTX));

  let inAdvance = false;
  let calledDuringAdvance = false;
  let snapshotCalls = 0;
  let advances = 0;
  const bothObserved = Promise.withResolvers<void>();

  const originalObserveCommits = harness.observeCommits.bind(harness);
  harness.observeCommits = (observer) =>
    originalObserveCommits({
      advance: (publication, context) => {
        inAdvance = true;
        try {
          observer.advance(publication, context);
        } finally {
          inAdvance = false;
        }
        advances += 1;
        if (advances >= 2) bothObserved.resolve();
      },
      end: (end) => observer.end(end),
    });

  interceptSnapshot(harness, (_args, next) => {
    snapshotCalls += 1;
    if (inAdvance) calledDuringAdvance = true;
    return next();
  });

  const feed = new LocalFeedPass(harness, { context: CTX });
  const scheduler = new RunScheduler(harness, storage, { context: CTX, compaction });
  t.after(async () => {
    feed.close();
    scheduler.close();
    await Promise.all([feed.idle(), scheduler.idle()]);
  });

  await harness.commit(async (tx) => {
    await tx.doc(LocalQueueDoc);
    await tx.doc(AgentScheduleDoc);
  }, CTX);

  await bothObserved.promise;
  await Promise.all([feed.idle(), scheduler.idle()]);

  assert.ok(snapshotCalls >= 2);
  assert.equal(
    calledDuringAdvance,
    false,
    "LocalFeedPass and RunScheduler must not call harness.snapshot inside observeCommits.advance",
  );
});

test("SerialPass defers execution while preserving active, idle, coalescing, and close semantics", async () => {
  const firstEntered = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  let runs = 0;

  const pass = new SerialPass(async () => {
    runs += 1;
    if (runs === 1) {
      firstEntered.resolve();
      await releaseFirst.promise;
    }
  });

  pass.request();
  pass.request();
  assert.equal(pass.active, true);
  assert.equal(runs, 0, "request must not invoke run synchronously");

  let idleResolved = false;
  const idlePromise = pass.idle().then(() => {
    idleResolved = true;
  });

  await firstEntered.promise;
  assert.equal(runs, 1);
  assert.equal(pass.active, true);
  assert.equal(idleResolved, false);

  pass.request();
  pass.request();
  releaseFirst.resolve();

  await idlePromise;
  assert.equal(runs, 2);
  assert.equal(pass.active, false);

  let skippedRuns = 0;
  const skipped = new SerialPass(async () => {
    skippedRuns += 1;
  });
  skipped.request();
  assert.equal(skipped.active, true);
  const skippedIdle = skipped.idle();
  skipped.close();
  assert.equal(skipped.active, false);
  await skippedIdle;
  await flushMicrotasks();
  assert.equal(skippedRuns, 0);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let inFlightRuns = 0;
  const inFlight = new SerialPass(async () => {
    inFlightRuns += 1;
    entered.resolve();
    await release.promise;
  });

  inFlight.request();
  await entered.promise;
  inFlight.request();
  inFlight.close();
  assert.equal(inFlight.active, true);

  let closedIdleResolved = false;
  const closedIdle = inFlight.idle().then(() => {
    closedIdleResolved = true;
  });
  await flushMicrotasks();
  assert.equal(closedIdleResolved, false);

  release.resolve();
  await closedIdle;
  assert.equal(inFlight.active, false);
  assert.equal(inFlightRuns, 1);
});

test("a new request preempts a delayed pass without a second wakeup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let runs = 0;
  const pass = new SerialPass(async () => {
    runs++;
    if (runs === 1) pass.requestAfter(100);
  });
  pass.request();
  await pass.idle();
  assert.equal(pass.active, true);

  pass.request();
  await pass.idle();
  assert.equal(runs, 2);
  assert.equal(pass.active, false);
  t.mock.timers.tick(100);
  await flushMicrotasks();
  assert.equal(runs, 2);
});

test("non-retry SerialPass does not retry on error and stays unaffected", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const errors: unknown[] = [];
  let runs = 0;
  const pass = new SerialPass(
    async () => {
      runs += 1;
      throw new Error(`boom-${runs}`);
    },
    { onError: (error) => errors.push(error) },
  );

  pass.request();
  await pass.idle();
  assert.equal(pass.active, false);
  assert.equal(runs, 1);
  assert.equal(errors.length, 1);

  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(runs, 1);
  assert.equal(pass.active, false);
});

test("opt-in retry applies bounded exponential backoff, resets on success, and stops on close or fatal errors", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const errors: unknown[] = [];
  let runs = 0;
  let failUntil = 100;

  const pass = new SerialPass(
    async () => {
      runs += 1;
      if (runs <= failUntil) {
        pass.request();
        throw new Error(`transient-${runs}`);
      }
    },
    {
      onError: (error) => errors.push(error),
      retry: { maxRetries: 4, baseDelayMs: 50, maxDelayMs: 150 },
    },
  );

  pass.request();
  await pass.idle();
  assert.equal(runs, 1);
  assert.equal(pass.active, true, "active stays true while retry timer is armed");

  for (const [delay, expectedRuns] of [
    [50, 2],
    [100, 3],
    [150, 4],
    [150, 5],
  ] as const) {
    t.mock.timers.tick(delay - 1);
    await flushMicrotasks();
    assert.equal(runs, expectedRuns - 1);

    t.mock.timers.tick(1);
    await flushMicrotasks();
    await pass.idle();
    assert.equal(runs, expectedRuns);
    assert.equal(pass.active, expectedRuns < 5);
  }
  assert.equal(errors.length, 5);

  t.mock.timers.tick(10_000);
  await flushMicrotasks();
  assert.equal(runs, 5);

  failUntil = 6;
  pass.request();
  await pass.idle();
  assert.equal(runs, 6);
  assert.equal(pass.active, true);

  t.mock.timers.tick(50);
  await flushMicrotasks();
  await pass.idle();
  assert.equal(runs, 7);
  assert.equal(pass.active, false);

  let closeRuns = 0;
  const closable = new SerialPass(
    async () => {
      closeRuns += 1;
      throw new Error("retryable");
    },
    { retry: { maxRetries: 5, baseDelayMs: 500, maxDelayMs: 2_000 } },
  );
  closable.request();
  await closable.idle();
  assert.equal(closeRuns, 1);
  assert.equal(closable.active, true);
  closable.close();
  assert.equal(closable.active, false);
  await closable.idle();
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  assert.equal(closeRuns, 1);

  let fatalRuns = 0;
  const fatal = new SerialPass(
    async () => {
      fatalRuns += 1;
      throw new SessionFailed(new Error("storage failed"));
    },
    {
      retry: {
        maxRetries: 5,
        baseDelayMs: 50,
        maxDelayMs: 200,
        shouldRetry: (error) => !(error instanceof SessionFailed),
      },
    },
  );
  fatal.request();
  await fatal.idle();
  assert.equal(fatalRuns, 1);
  assert.equal(fatal.active, false);
  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(fatalRuns, 1);

  let wakeupRuns = 0;
  const bounded = new SerialPass(
    async () => {
      wakeupRuns += 1;
      throw new Error("still failing");
    },
    { retry: { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 500 } },
  );
  for (let expected = 1; expected <= 3; expected++) {
    bounded.request();
    await bounded.idle();
    assert.equal(wakeupRuns, expected);
    assert.equal(bounded.active, expected < 3);
  }
});

test("RunScheduler retries a transient non-storage AgentScheduleDoc failure and cleans up promptly on close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const storage = new MemoryStorage();
  const harness = await openHarness(storage);
  t.after(() => harness.close(CTX));

  let snapshotCalls = 0;
  let failTimes = 1;
  interceptSnapshot(harness, (args, next) => {
    if (args[0] === AgentScheduleDoc) {
      snapshotCalls += 1;
      if (failTimes > 0) {
        failTimes -= 1;
        return Promise.reject(new Error("transient work queue snapshot error"));
      }
    }
    return next();
  });

  const errors: unknown[] = [];
  const scheduler = new RunScheduler(harness, storage, {
    context: CTX,
    compaction,
    onError: (error) => errors.push(error),
    retry: { baseDelayMs: 20, maxDelayMs: 80, maxRetries: 3 },
  });
  t.after(async () => {
    scheduler.close();
    await scheduler.idle();
  });

  scheduler.request();
  await scheduler.idle();
  assert.equal(errors.length, 1);
  assert.equal(scheduler.active, true);

  t.mock.timers.tick(20);
  await flushMicrotasks();
  await scheduler.idle();
  assert.equal(snapshotCalls, 2);
  assert.equal(scheduler.active, false);

  failTimes = 10;
  const slowScheduler = new RunScheduler(harness, storage, {
    context: CTX,
    compaction,
    onError: () => undefined,
    retry: { baseDelayMs: 5_000, maxDelayMs: 5_000, maxRetries: 3 },
  });
  slowScheduler.request();
  await slowScheduler.idle();
  assert.equal(slowScheduler.active, true);

  slowScheduler.close();
  await slowScheduler.idle();
  assert.equal(slowScheduler.active, false);
  const callsAfterClose = snapshotCalls;
  t.mock.timers.tick(10_000);
  await flushMicrotasks();
  assert.equal(snapshotCalls, callsAfterClose);
});

test("DocumentPass and RunScheduler stop retrying immediately on real storage failure, direct close, or ReadOnlySession", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

  const storage = new MemoryStorage();
  const harness = await openHarness(storage);
  t.after(() => harness.close(CTX).catch(() => undefined));

  const feedErrors: unknown[] = [];
  const schedulerErrors: unknown[] = [];
  const feed = new LocalFeedPass(harness, {
    context: CTX,
    onError: (error) => feedErrors.push(error),
    retry: { baseDelayMs: 10, maxDelayMs: 40, maxRetries: 5 },
  });
  const scheduler = new RunScheduler(harness, storage, {
    context: CTX,
    compaction,
    onError: (error) => schedulerErrors.push(error),
    retry: { baseDelayMs: 10, maxDelayMs: 40, maxRetries: 5 },
  });
  t.after(async () => {
    feed.close();
    scheduler.close();
    await Promise.all([feed.idle(), scheduler.idle()]);
  });

  const findDocument = storage.findDocument.bind(storage);
  let storageCalls = 0;
  storage.findDocument = async (...args) => {
    storageCalls += 1;
    if (args[0].kind === LocalQueueDoc.definition.kind) {
      throw new Error("disk read failure");
    }
    return findDocument(...args);
  };

  feed.request();
  await feed.idle();

  assert.equal((await harness.closed).kind, "failed");
  assert.equal(feed.active, false);
  assert.equal(scheduler.active, false);
  assert.equal(feedErrors.length, 1);

  const callsAfterFailure = storageCalls;
  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(feedErrors.length, 1, "failed session must not retry LocalFeedPass");
  assert.equal(schedulerErrors.length, 0, "failed session must not retry RunScheduler");
  assert.equal(storageCalls, callsAfterFailure);

  const closableHarness = await openHarness();
  t.after(() => closableHarness.close(CTX).catch(() => undefined));
  let feedAttempts = 0;
  interceptSnapshot(closableHarness, (args, next) => {
    if (args[0] === LocalQueueDoc) {
      feedAttempts += 1;
      return Promise.reject(new Error("transient before close"));
    }
    return next();
  });

  const closableFeed = new LocalFeedPass(closableHarness, {
    context: CTX,
    retry: { baseDelayMs: 25, maxDelayMs: 100, maxRetries: 5 },
  });
  closableFeed.request();
  await closableFeed.idle();
  assert.equal(feedAttempts, 1);
  assert.equal(closableFeed.active, true);

  await closableHarness.close(CTX);
  assert.equal(closableFeed.active, false);
  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(feedAttempts, 1, "direct harness.close must cancel pending retries");

  const roStorage = new MemoryStorage();
  const roHarness = await openHarness(roStorage);
  t.after(() => roHarness.close(CTX));
  const controller = new AbortController();
  let readOnlyAttempts = 0;
  interceptSnapshot(roHarness, () => {
    readOnlyAttempts += 1;
    return Promise.reject(new ReadOnlySession("commit"));
  });

  const roScheduler = new RunScheduler(roHarness, roStorage, {
    context: withAbortSignal(controller.signal, CTX),
    compaction,
    retry: { baseDelayMs: 10, maxDelayMs: 40, maxRetries: 5 },
  });
  t.after(async () => {
    roScheduler.close();
    await roScheduler.idle();
  });

  roScheduler.request();
  await roScheduler.idle();
  const attemptsAtFailure = readOnlyAttempts;
  assert.ok(attemptsAtFailure >= 1);
  assert.equal(roScheduler.active, false);
  t.mock.timers.tick(1_000);
  await flushMicrotasks();
  assert.equal(readOnlyAttempts, attemptsAtFailure);
  controller.abort();
});
