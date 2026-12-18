import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  ReadOnlySession,
  SessionFailed,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { TicketsDoc } from "../src/docs.ts";
import { RouterOutboxDoc } from "../src/events.ts";
import { RouterFeed } from "../src/router-feed.ts";
import { RunScheduler } from "../src/run-scheduler.ts";
import { SerialPass } from "../src/serial-pass.ts";

const CTX = BACKGROUND_CONTEXT;

async function openHarness(storage = new MemoryStorage()): Promise<Harness> {
  return Harness.open(storage, { models: createModels(), registry: createRegistry() }, CTX);
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

test("SerialPass.request inside observeCommits defers Session API calls until advance returns", async (t) => {
  const harness = await openHarness();
  t.after(() => harness.close(CTX));

  let inAdvance = false;
  let calledDuringAdvance = false;
  let snapshotCalls = 0;

  const originalSnapshot = harness.snapshot.bind(harness) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  harness.snapshot = ((...args: unknown[]) => {
    snapshotCalls += 1;
    if (inAdvance) calledDuringAdvance = true;
    return originalSnapshot(...args);
  }) as Harness["snapshot"];

  const pass = new SerialPass(async () => {
    await harness.snapshot(TicketsDoc, CTX);
  });
  t.after(() => pass.close());

  let observed = false;
  const observation = harness.observeCommits({
    advance: () => {
      observed = true;
      inAdvance = true;
      try {
        pass.request();
      } finally {
        inAdvance = false;
      }
    },
    end: () => undefined,
  });
  t.after(() => observation.detach());

  await harness.commit(async (tx) => {
    const doc = await tx.doc(TicketsDoc);
    doc.tickets = [];
  }, CTX);

  await new Promise((resolve) => setTimeout(resolve, 20));
  await pass.idle();

  assert.equal(observed, true);
  assert.ok(snapshotCalls > 0);
  assert.equal(
    calledDuringAdvance,
    false,
    "SerialPass must not call harness.snapshot before observeCommits.advance returns",
  );
});

test("RouterFeed and RunScheduler never call Session APIs synchronously inside observeCommits.advance", async (t) => {
  const harness = await openHarness();
  t.after(() => harness.close(CTX));

  let inAdvance = false;
  let calledDuringAdvance = false;
  let snapshotCalls = 0;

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
      },
      end: (end) => observer.end(end),
    });

  const originalSnapshot = harness.snapshot.bind(harness) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  harness.snapshot = ((...args: unknown[]) => {
    snapshotCalls += 1;
    if (inAdvance) calledDuringAdvance = true;
    return originalSnapshot(...args);
  }) as Harness["snapshot"];

  const feed = new RouterFeed(harness, { context: CTX });
  const scheduler = new RunScheduler(harness, {
    context: CTX,
    stopTasks: async () => 0,
  });
  t.after(async () => {
    feed.close();
    scheduler.close();
    await Promise.all([feed.idle(), scheduler.idle()]);
  });

  await harness.commit(async (tx) => {
    await tx.doc(RouterOutboxDoc);
    await tx.doc(TicketsDoc);
  }, CTX);

  await new Promise((resolve) => setTimeout(resolve, 20));
  await Promise.all([feed.idle(), scheduler.idle()]);

  assert.ok(snapshotCalls >= 2);
  assert.equal(
    calledDuringAdvance,
    false,
    "RouterFeed and RunScheduler must not call harness.snapshot inside observeCommits.advance",
  );
});

test("SerialPass defers execution while preserving active, idle, and coalescing semantics", async () => {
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

  assert.equal(pass.active, false);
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
  assert.equal(idleResolved, true);
});

test("SerialPass close cancels a pending deferred start and waits only for an in-flight run", async () => {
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

test("non-retry SerialPass does not retry on error and stays unaffected", async () => {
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

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(runs, 1);
  assert.equal(pass.active, false);
});

test("opt-in retry applies bounded exponential backoff, resets on success, and avoids hot loops", async (t) => {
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

  t.mock.timers.tick(49);
  await flushMicrotasks();
  assert.equal(runs, 1);

  t.mock.timers.tick(1);
  await flushMicrotasks();
  await pass.idle();
  assert.equal(runs, 2);
  assert.equal(pass.active, true);

  t.mock.timers.tick(99);
  await flushMicrotasks();
  assert.equal(runs, 2);

  t.mock.timers.tick(1);
  await flushMicrotasks();
  await pass.idle();
  assert.equal(runs, 3);
  assert.equal(pass.active, true);

  t.mock.timers.tick(149);
  await flushMicrotasks();
  assert.equal(runs, 3);

  t.mock.timers.tick(1);
  await flushMicrotasks();
  await pass.idle();
  assert.equal(runs, 4);
  assert.equal(pass.active, true);

  t.mock.timers.tick(150);
  await flushMicrotasks();
  await pass.idle();
  assert.equal(runs, 5);
  assert.equal(pass.active, false, "gives up after maxRetries");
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
});

test("SerialPass retry stops on close, non-retryable errors, and bounds external wakeups", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });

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
  bounded.request();
  await bounded.idle();
  assert.equal(wakeupRuns, 1);
  assert.equal(bounded.active, true);

  bounded.request();
  await bounded.idle();
  assert.equal(wakeupRuns, 2);
  assert.equal(bounded.active, true);

  bounded.request();
  await bounded.idle();
  assert.equal(wakeupRuns, 3);
  assert.equal(bounded.active, false, "external request during backoff must not bypass maxRetries");
});

test("RunScheduler retries a transient non-storage failure and cleans up promptly on close", async (t) => {
  const harness = await openHarness();
  t.after(() => harness.close(CTX));

  const originalSnapshot = harness.snapshot.bind(harness) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  let snapshotCalls = 0;
  let failTimes = 1;
  harness.snapshot = ((...args: unknown[]) => {
    if (args[0] === TicketsDoc) {
      snapshotCalls += 1;
      if (failTimes > 0) {
        failTimes -= 1;
        return Promise.reject(new Error("transient tickets snapshot error"));
      }
    }
    return originalSnapshot(...args);
  }) as Harness["snapshot"];

  const errors: unknown[] = [];
  const scheduler = new RunScheduler(harness, {
    context: CTX,
    onError: (error) => errors.push(error),
    retry: { baseDelayMs: 20, maxDelayMs: 80, maxRetries: 3 },
    stopTasks: async () => 0,
  });
  t.after(async () => {
    scheduler.close();
    await scheduler.idle();
  });

  scheduler.request();
  await scheduler.idle();
  assert.equal(errors.length, 1);
  assert.equal(scheduler.active, true);

  await new Promise((resolve) => setTimeout(resolve, 60));
  await scheduler.idle();
  assert.equal(snapshotCalls, 2);
  assert.equal(scheduler.active, false);

  failTimes = 10;
  const slowScheduler = new RunScheduler(harness, {
    context: CTX,
    onError: () => undefined,
    retry: { baseDelayMs: 5_000, maxDelayMs: 5_000, maxRetries: 3 },
    stopTasks: async () => 0,
  });
  slowScheduler.request();
  await slowScheduler.idle();
  assert.equal(slowScheduler.active, true);

  const startedAt = Date.now();
  slowScheduler.close();
  await slowScheduler.idle();
  assert.equal(slowScheduler.active, false);
  assert.ok(Date.now() - startedAt < 500, "close must cancel retry timer immediately");
});

test("RouterFeed and RunScheduler stop retrying immediately on real storage failure or session close", async (t) => {
  const storage = new MemoryStorage();
  const harness = await openHarness(storage);
  t.after(() => harness.close(CTX).catch(() => undefined));

  const feedErrors: unknown[] = [];
  const schedulerErrors: unknown[] = [];
  const feed = new RouterFeed(harness, {
    context: CTX,
    onError: (error) => feedErrors.push(error),
    retry: { baseDelayMs: 10, maxDelayMs: 40, maxRetries: 5 },
  });
  const scheduler = new RunScheduler(harness, {
    context: CTX,
    onError: (error) => schedulerErrors.push(error),
    retry: { baseDelayMs: 10, maxDelayMs: 40, maxRetries: 5 },
    stopTasks: async () => 0,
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
    if (args[0].kind === RouterOutboxDoc.definition.kind) {
      throw new Error("disk read failure");
    }
    return findDocument(...args);
  };

  feed.request();
  await feed.idle();

  const end = await harness.closed;
  assert.equal(end.kind, "failed");
  assert.equal(feed.active, false);
  assert.equal(scheduler.active, false);
  assert.equal(feedErrors.length, 1);

  const callsAfterFailure = storageCalls;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(feedErrors.length, 1, "failed session must not retry RouterFeed");
  assert.equal(schedulerErrors.length, 0, "failed session must not retry RunScheduler");
  assert.equal(storageCalls, callsAfterFailure);
  assert.equal(feed.active, false);
  assert.equal(scheduler.active, false);
});

test("RouterFeed and RunScheduler stop retrying on direct harness close, aborted context, or ReadOnlySession", async (t) => {
  const harness = await openHarness();
  t.after(() => harness.close(CTX).catch(() => undefined));

  const originalSnapshot = harness.snapshot.bind(harness) as (
    ...args: unknown[]
  ) => Promise<unknown>;
  let feedAttempts = 0;
  harness.snapshot = ((...args: unknown[]) => {
    if (args[0] === RouterOutboxDoc) {
      feedAttempts += 1;
      return Promise.reject(new Error("transient before close"));
    }
    return originalSnapshot(...args);
  }) as Harness["snapshot"];

  const feed = new RouterFeed(harness, {
    context: CTX,
    retry: { baseDelayMs: 25, maxDelayMs: 100, maxRetries: 5 },
  });
  feed.request();
  await feed.idle();
  assert.equal(feedAttempts, 1);
  assert.equal(feed.active, true);

  await harness.close(CTX);
  assert.equal(feed.active, false);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(feedAttempts, 1, "direct harness.close must cancel pending retries");

  const abortedHarness = await openHarness();
  t.after(() => abortedHarness.close(CTX));
  const controller = new AbortController();
  const living = withAbortSignal(controller.signal, CTX);
  let readOnlyAttempts = 0;
  abortedHarness.snapshot = (() => {
    readOnlyAttempts += 1;
    return Promise.reject(new ReadOnlySession("commit"));
  }) as Harness["snapshot"];

  const roScheduler = new RunScheduler(abortedHarness, {
    context: living,
    retry: { baseDelayMs: 10, maxDelayMs: 40, maxRetries: 5 },
    stopTasks: async () => 0,
  });
  t.after(async () => {
    roScheduler.close();
    await roScheduler.idle();
  });

  roScheduler.request();
  await roScheduler.idle();
  assert.equal(readOnlyAttempts, 1);
  assert.equal(roScheduler.active, false);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(readOnlyAttempts, 1);
  controller.abort();
});
