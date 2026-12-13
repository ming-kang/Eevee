import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type Conversation,
  createRegistry,
  type EntryId,
  Harness,
  UserEntry,
} from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { InMemoryLeafStore, MemoryQueryError, renderMemoryView } from "@eevee/memory";
import { MemorySummariesDoc } from "../src/docs.ts";
import { RouterMemory } from "../src/memory-runtime.ts";
import { RouterMemorySummaries } from "../src/memory-summaries.ts";
import { isProjectQuiet, openTestProject, startTicket, waitFor } from "./project-fixture.ts";

const makeUsage = (tokens: number, cost: number): Usage => ({
  input: tokens,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: tokens,
  cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

test("RouterMemorySummaries serializes concurrent mutations and keeps local cache matching the durable doc", async () => {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  let active = 0;
  let maxActive = 0;
  let failNext = false;
  const wrapped = new Proxy(harness, {
    get(target, property) {
      if (property === "commit") {
        return async (...args: Parameters<Harness["commit"]>) => {
          active++;
          maxActive = Math.max(maxActive, active);
          try {
            await new Promise((resolve) => setTimeout(resolve, 10));
            if (failNext) {
              failNext = false;
              throw new Error("injected commit failure");
            }
            return await target.commit(...args);
          } finally {
            active--;
          }
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  try {
    const summaries = await RouterMemorySummaries.open(wrapped, BACKGROUND_CONTEXT);
    const initialVersion = summaries.version;

    await Promise.all([
      summaries.commitFailure("0+1", { count: 1, nextRetryAt: 100, lastError: "first" }, [
        { modelKey: "m/a", usage: makeUsage(10, 0.01) },
      ]),
      summaries.clearFailures(),
      summaries.commitFailure("1+1", { count: 1, nextRetryAt: 200, lastError: "second" }, [
        { modelKey: "m/a", usage: makeUsage(20, 0.02) },
      ]),
      summaries.commitSummary("1+1", "summary one", [
        { modelKey: "m/a", usage: makeUsage(30, 0.03) },
      ]),
      summaries.commitSummary("0+1", "summary zero", [
        { modelKey: "m/b", usage: makeUsage(40, 0.04) },
      ]),
    ]);

    assert.equal(maxActive, 1);
    assert.equal(summaries.version, initialVersion + 5);
    const doc = await harness.snapshot(MemorySummariesDoc, BACKGROUND_CONTEXT);
    assert.ok(doc !== undefined);
    assert.deepEqual(
      {
        "0+1": summaries.summary("0+1"),
        "1+1": summaries.summary("1+1"),
      },
      doc.summaries,
    );
    assert.equal(summaries.summary("0+1"), "summary zero");
    assert.equal(summaries.summary("1+1"), "summary one");
    assert.deepEqual(summaries.failures(), doc.failures);
    assert.deepEqual(summaries.failures(), {});
    assert.deepEqual(summaries.usage(), doc.usage);
    assert.equal(doc.usage["m/a"]?.totalTokens, 60);
    assert.equal(doc.usage["m/b"]?.totalTokens, 40);

    failNext = true;
    const [failed, recovered] = await Promise.allSettled([
      summaries.commitFailure("2+1", { count: 1, nextRetryAt: 300, lastError: "transient" }, [
        { modelKey: "m/a", usage: makeUsage(99, 0.99) },
      ]),
      summaries.commitSummary("2+1", "summary two", [
        { modelKey: "m/a", usage: makeUsage(5, 0.005) },
      ]),
    ]);
    assert.equal(failed.status, "rejected");
    assert.equal(recovered.status, "fulfilled");
    assert.equal(maxActive, 1);

    const afterRecovery = await harness.snapshot(MemorySummariesDoc, BACKGROUND_CONTEXT);
    assert.equal(summaries.summary("2+1"), "summary two");
    assert.equal(summaries.failure("2+1"), undefined);
    assert.deepEqual(summaries.failures(), afterRecovery?.failures);
    assert.deepEqual(summaries.usage(), afterRecovery?.usage);
    assert.equal(afterRecovery?.usage["m/a"]?.totalTokens, 65);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("RouterMemory skips redundant paging when clean and updates latestView from observeCommits", async () => {
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    BACKGROUND_CONTEXT,
  );
  const root = await harness.root(BACKGROUND_CONTEXT);
  const calls: { readonly order: string | undefined; readonly minEntryId: number | undefined }[] =
    [];
  let gate: Promise<void> | undefined;
  const spyRoot = new Proxy(root, {
    get(target, property) {
      if (property === "entries") {
        return async (...args: Parameters<Conversation["entries"]>) => {
          const [query] = args;
          calls.push({ order: query.order, minEntryId: query.minEntryId });
          const page = await target.entries(...args);
          if (gate !== undefined) {
            const currentGate = gate;
            gate = undefined;
            await currentGate;
          }
          return page;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const store = new InMemoryLeafStore();
  const summaries = await RouterMemorySummaries.open(harness, BACKGROUND_CONTEXT);
  const memory = new RouterMemory({
    harness,
    root: spyRoot,
    store,
    summaries,
    summarizer: () => undefined,
    context: BACKGROUND_CONTEXT,
  });

  const appendUser = (text: string, timestamp: number) =>
    harness.commit(
      (tx) =>
        tx.appendEntry(UserEntry, root.id, {
          model: [{ role: "user", content: text, timestamp }],
        }),
      BACKGROUND_CONTEXT,
    );

  const countByOrder = (order: "ascending" | "descending") =>
    calls.filter((call) => call.order === order).length;

  try {
    await appendUser("initial alpha note", 1_700_000_000_000);

    const firstOverview = await memory.overview(BACKGROUND_CONTEXT);
    assert.equal(firstOverview.status.ready, true);
    assert.equal(firstOverview.status.leafCount, 1);
    assert.equal(firstOverview.lastView, undefined);
    assert.ok(countByOrder("ascending") >= 1);
    assert.ok(countByOrder("descending") >= 1);

    calls.length = 0;
    const search = await memory.search({ query: "alpha" }, BACKGROUND_CONTEXT);
    const zoom = await memory.zoom({ span: "0" }, BACKGROUND_CONTEXT);
    const overview = await memory.overview(BACKGROUND_CONTEXT);
    assert.equal(search.hits.length, 1);
    assert.equal(zoom.kind, "leaf");
    assert.equal(overview.status.leafCount, 1);
    assert.equal(calls.length, 0);

    await memory.sync(BACKGROUND_CONTEXT);
    assert.equal(countByOrder("ascending"), 1);
    assert.equal(countByOrder("descending"), 0);

    calls.length = 0;
    const second = await appendUser("second beta topic", 1_700_000_060_000);
    const betaHits = await memory.search({ query: "beta" }, BACKGROUND_CONTEXT);
    assert.equal(betaHits.hits.length, 1);
    assert.equal(countByOrder("ascending"), 1);
    assert.equal(countByOrder("descending"), 0);

    calls.length = 0;
    await memory.search({ query: "beta" }, BACKGROUND_CONTEXT);
    assert.equal(calls.length, 0);

    const viewText = renderMemoryView(
      {
        spans: [{ start: 0, size: 1 }],
        lines: ["0+1 2023-11-14 22:13 user | initial alpha note"],
      },
      "Open Tickets: none\nPending Inbox: none",
    );
    const compacted = await harness.commit(
      (tx) =>
        tx.appendEntry(CompactionEntry, root.id, {
          head: second.id as EntryId,
          model: [{ role: "user", content: viewText, timestamp: 1_700_000_120_000 }],
          data: { reason: "manual" },
        }),
      BACKGROUND_CONTEXT,
    );

    calls.length = 0;
    const latest = await memory.latestView(BACKGROUND_CONTEXT);
    assert.deepEqual(latest, {
      entryId: compacted.id,
      at: 1_700_000_120_000,
      lines: ["0+1 2023-11-14 22:13 user | initial alpha note"],
      opening: "Open Tickets: none\nPending Inbox: none",
    });
    assert.equal(countByOrder("descending"), 0);

    const afterCompaction = await memory.overview(BACKGROUND_CONTEXT);
    assert.deepEqual(afterCompaction.lastView, latest);
    assert.equal(countByOrder("descending"), 0);
    assert.equal(countByOrder("ascending"), 1);

    await harness.commit(
      (tx) =>
        tx.appendEntry(CompactionEntry, root.id, {
          head: second.id as EntryId,
          model: [
            { role: "user", content: "## Goal\nNo memory block.", timestamp: 1_700_000_180_000 },
          ],
          data: { reason: "manual" },
        }),
      BACKGROUND_CONTEXT,
    );
    calls.length = 0;
    assert.deepEqual(await memory.latestView(BACKGROUND_CONTEXT), latest);
    assert.equal(countByOrder("descending"), 0);

    await appendUser("before mid-pass pause", 1_700_000_240_000);
    let releaseGate!: () => void;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const pausedRead = memory.search({ query: "pause" }, BACKGROUND_CONTEXT);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await appendUser("committed during ingest pass", 1_700_000_300_000);
    const concurrentRead = memory.search({ query: "during" }, BACKGROUND_CONTEXT);
    const waiterRead = memory.search({ query: "during" }, BACKGROUND_CONTEXT);
    releaseGate();
    const [pausedResult, concurrentResult, waiterResult] = await Promise.all([
      pausedRead,
      concurrentRead,
      waiterRead,
    ]);
    assert.equal(pausedResult.hits.length, 1);
    assert.equal(concurrentResult.hits.length, 1);
    assert.equal(waiterResult.hits.length, 1);

    calls.length = 0;
    const cachedCheck = await memory.search({ query: "during" }, BACKGROUND_CONTEXT);
    assert.equal(cachedCheck.hits.length, 1);
    assert.equal(calls.length, 0);
  } finally {
    await memory.close();
    await harness.close(BACKGROUND_CONTEXT);
  }
});

test("Dreamer summaries commit with their usage and survive a leaf table rebuild", async () => {
  const router = fauxProvider({ provider: "router-faux", models: [{ id: "router" }] });
  const dreamer = fauxProvider({ provider: "dreamer-faux", models: [{ id: "dreamer" }] });
  router.setResponses([
    fauxAssistantMessage("我们决定使用 SQLite WAL\uff0c理由如下。".repeat(40)),
    fauxAssistantMessage("好的。"),
  ]);
  dreamer.setResponses([fauxAssistantMessage("助手决定用 SQLite WAL。")]);
  const backing = new MemoryStorage();
  const storage = new Proxy(backing, {
    get(target, property) {
      if (property === "close") return async () => {};
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const fixture = await openTestProject({
    faux: router,
    fauxProviders: [router, dreamer],
    storage,
    prefix: "eevee-memory-dreamer-",
    projectId: "dreamer",
    config: {
      title: "Dreamer",
      modelSlots: {
        router: { provider: router.provider.id, modelId: "router" },
        worker: { provider: router.provider.id, modelId: "router" },
        dreamer: { provider: dreamer.provider.id, modelId: "dreamer" },
      },
    },
    project: { memoryLeafStore: () => new InMemoryLeafStore() },
  });
  try {
    const first = fixture.project;
    await first.router.send("用什么存储？");
    await first.root.waitForIdle(BACKGROUND_CONTEXT);
    await first.router.send("就这么定了。");
    await first.root.waitForIdle(BACKGROUND_CONTEXT);
    await waitFor(async () => {
      const doc = await first.harness.snapshot(MemorySummariesDoc, BACKGROUND_CONTEXT);
      return doc?.summaries["1+1"] !== undefined;
    }, "leaf summary");
    const doc = await first.harness.snapshot(MemorySummariesDoc, BACKGROUND_CONTEXT);
    assert.equal(doc?.summaries["1+1"], "助手决定用 SQLite WAL。");
    assert.ok((doc?.usage[`${dreamer.provider.id}/dreamer`]?.totalTokens ?? 0) > 0);
    assert.ok((await first.usageReport(BACKGROUND_CONTEXT)).byRole.dreamer.totalTokens > 0);
    assert.deepEqual(
      { ...first.memory.status(), lastError: undefined },
      {
        ready: true,
        leafCount: 3,
        active: true,
        inFlight: 0,
        pending: 0,
        failed: 0,
        lastError: undefined,
      },
    );
    await first.close();

    const reopened = await openTestProject({
      dir: fixture.dir,
      storage,
      configCell: fixture.config,
      faux: router,
      fauxProviders: [router, dreamer],
      models: fixture.models,
      projectId: "dreamer",
      project: { memoryLeafStore: () => new InMemoryLeafStore() },
    });
    try {
      const zoomed = await reopened.project.memory.zoom({ span: "0+2" });
      assert.equal(reopened.project.memory.status().leafCount, 3);
      assert.equal(zoomed.kind, "branch");
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(dreamer.state.callCount, 1);
      const status = reopened.project.memory.status();
      assert.equal(status.pending, 0);
      assert.equal(status.failed, 0);
      const line =
        zoomed.kind === "branch"
          ? zoomed.nodes.map((node) => `${node.head} | ${node.text}`).join("\n")
          : "";
      assert.match(line, /1\+1 \S+ \S+ assistant \| 助手决定用 SQLite WAL。/);
    } finally {
      await reopened.close();
    }
  } finally {
    await fixture.close();
  }
});

test("a report entry leads back to the Worker's original reply", async () => {
  const workerReply = "Implemented MaxWeight in `algorithms/max_weight.py`; unit tests pass.";
  const fixture = await openTestProject({
    prefix: "eevee-memory-report-",
    projectId: "memory-report",
    config: { title: "Report" },
    responses: [fauxAssistantMessage(workerReply), fauxAssistantMessage("Noted.")],
    project: { memoryLeafStore: () => new InMemoryLeafStore() },
  });
  const project = fixture.project;
  try {
    const started = await startTicket(project, { title: "Baseline", prompt: "Add MaxWeight" });
    await waitFor(() => isProjectQuiet(project), "the report reaching the Router");
    const [hit] = (await project.memory.search({ sources: ["report"] })).hits;
    assert.ok(hit?.report?.answerEntryId !== undefined);
    assert.deepEqual(hit.ticketIds, [started.id]);
    const reply = await project.memory.reportReply(hit.leafId);
    assert.equal(reply.conversationId, started.conversationId);
    assert.equal(reply.entryId, hit.report.answerEntryId);
    assert.equal(reply.text, workerReply);
    await assert.rejects(
      project.memory.reportReply(hit.leafId + 5),
      (error: unknown) => error instanceof MemoryQueryError && error.code === "not_found",
    );
  } finally {
    await fixture.close();
  }
});
