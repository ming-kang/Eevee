import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  type EntryRecord,
  type HarnessSettings,
  UsageDoc,
} from "@earendil-works/pi-durable";
import { CompactionTotalsDoc, DailyUsageDoc } from "../src/docs.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import { projectUsage } from "../src/usage.ts";
import {
  compactTicketWorker,
  conversationEntries,
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
  waitForTicketWorkerCleanup,
} from "./project-fixture.ts";

const MODEL_ID = "faux-1";

function entryText(entry: EntryRecord): string {
  const message = entry.model?.[0];
  return message === undefined ? "" : messageText(message);
}

test("worker cached-compaction usage records into pi.usage once and reports compaction totals", async () => {
  const settings: HarnessSettings = {
    compaction: {
      enabled: true,
      keepRecentTokens: 20,
      reserveTokens: 1000,
      backgroundTokens: 0,
    },
  };
  const fixture = await openTestProject({ project: { settings } });
  try {
    const pad = "detailed compaction context padding ".repeat(12);
    const brain: FauxResponseFactory = (context) => {
      const last = lastNonSystem(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("<kept-start>")) {
          return fauxAssistantMessage("## Goal\nVerify cached compaction usage accounting.");
        }
        if (text.includes("compaction-worker-task")) {
          return fauxAssistantMessage(
            [fauxToolCall("write", { path: "compaction.txt", content: `compaction body ${pad}` })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("compaction worker final report")) {
          return fauxAssistantMessage("router saw compactor handoff");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "write") {
        return fauxAssistantMessage(`compaction worker final report ${pad}`);
      }
      throw new Error(`unexpected model context: ${JSON.stringify(context.messages)}`);
    };
    fixture.faux.setResponses(fauxResponses(brain));

    const started = await startTicket(fixture.project, {
      title: "compactor",
      prompt: `compaction-worker-task ${pad}`,
    });

    await waitFor(
      async () =>
        (await conversationEntries(fixture.project.root, 500)).some((entry) =>
          entryText(entry).includes("router saw compactor handoff"),
        ),
      "compactor handoff and router answer",
    );

    const workerConversation = await fixture.project.harness.conversation(
      workerConversationId(started.workerId),
      BACKGROUND_CONTEXT,
    );
    assert.ok(workerConversation !== undefined);

    const key = `${fixture.faux.provider.id}/${MODEL_ID}`;
    const report = await fixture.project.usageReport();
    const usageBefore = report.usage;
    const beforeTokens = usageBefore.models[key]?.totalTokens ?? 0;
    assert.ok(beforeTokens > 0);
    const beforeCost = usageBefore.models[key]?.cost.total ?? 0;
    const byTicket = await fixture.project.ticketUsage();
    assert.deepEqual(Object.keys(byTicket), [started.id]);
    const ticketTotals = byTicket[started.id];
    assert.ok(ticketTotals !== undefined && ticketTotals.totalTokens > 0);
    assert.equal(ticketTotals.totalTokens, report.byRole.worker.totalTokens);
    assert.equal(ticketTotals.cost, report.byRole.worker.cost);
    assert.ok(report.byRole.router.totalTokens > 0);
    assert.deepEqual(report.byRole.compaction, { totalTokens: 0, cost: 0 });
    assert.equal(
      ticketTotals.input + ticketTotals.output + ticketTotals.cacheRead + ticketTotals.cacheWrite,
      ticketTotals.totalTokens,
    );

    const compacted = await compactTicketWorker(fixture.project, started.workerId);
    assert.equal(compacted, true);
    await workerConversation.waitForIdle(BACKGROUND_CONTEXT);

    const afterReport = await fixture.project.usageReport();
    const usageAfter = afterReport.usage;
    const recorded = await fixture.project.harness.snapshot(
      CompactionTotalsDoc,
      BACKGROUND_CONTEXT,
    );
    assert.ok(recorded !== undefined && recorded.totalTokens > 0);
    assert.ok(recorded.cost >= 0);

    const direct = await fixture.project.harness.usage(BACKGROUND_CONTEXT);
    const afterTokens = usageAfter.models[key]?.totalTokens ?? 0;
    assert.equal(afterTokens, direct.models[key]?.totalTokens);
    assert.equal(afterTokens - beforeTokens, recorded.totalTokens);
    const afterCost = usageAfter.models[key]?.cost.total ?? 0;
    assert.ok(afterCost - beforeCost >= recorded.cost);
    assert.deepEqual(afterReport.byRole.compaction, {
      totalTokens: recorded.totalTokens,
      cost: recorded.cost,
    });
    assert.ok(afterReport.byRole.worker.totalTokens > report.byRole.worker.totalTokens);
    assert.equal(
      afterReport.byRole.worker.totalTokens - report.byRole.worker.totalTokens,
      recorded.totalTokens,
    );
    assert.equal(afterReport.byRole.router.totalTokens, report.byRole.router.totalTokens);
    const afterTicketUsage = (await fixture.project.ticketUsage())[started.id];
    assert.equal(afterTicketUsage?.totalTokens, afterReport.byRole.worker.totalTokens);
    assert.equal(afterTicketUsage?.cost, afterReport.byRole.worker.cost);
    assert.deepEqual(await fixture.project.usageReport(), afterReport);

    fixture.faux.setResponses(fauxResponses(() => fauxAssistantMessage("idle")));
    const reopened = await fixture.restart();
    const reopenedTotals = await reopened.harness.snapshot(CompactionTotalsDoc, BACKGROUND_CONTEXT);
    assert.deepEqual(reopenedTotals, recorded);
    const reopenedUsage = await reopened.usageReport();
    assert.deepEqual(reopenedUsage.byRole.compaction, afterReport.byRole.compaction);
    assert.ok((reopenedUsage.usage.models[key]?.totalTokens ?? 0) >= afterTokens);
  } finally {
    await fixture.close();
  }
});

test("daily usage persists watermarks in DailyUsageDoc, scans only unseen entries across multi-page logs, and is idempotent under concurrency", async () => {
  const fixture = await openTestProject();

  const day1 = Date.UTC(2026, 3, 10, 12, 0, 0);
  const day2 = Date.UTC(2026, 3, 11, 15, 30, 0);
  const day3 = Date.UTC(2026, 3, 12, 8, 15, 0);

  const makeAssistant = (
    text: string,
    timestamp: number,
    tokens: {
      input: number;
      output: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost: number;
    },
  ) => ({
    ...fauxAssistantMessage(text, { timestamp }),
    usage: {
      input: tokens.input,
      output: tokens.output,
      cacheRead: tokens.cacheRead ?? 0,
      cacheWrite: tokens.cacheWrite ?? 0,
      totalTokens:
        tokens.input + tokens.output + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0),
      cost: {
        input: tokens.cost,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: tokens.cost,
      },
    },
  });

  try {
    const started = await startTicket(fixture.project, {
      title: "Usage ticket",
      prompt: "Usage ticket",
    });
    const workerConvId = workerConversationId(started.workerId);

    await fixture.project.harness.commit(async (tx) => {
      await tx.appendEntry(AssistantEntry, fixture.project.root.id, {
        model: [makeAssistant("r1", day1, { input: 100, output: 40, cacheRead: 10, cost: 0.01 })],
      });
      for (let i = 0; i < 520; i += 1) {
        await tx.appendEntry(AssistantEntry, workerConvId, {
          model: [makeAssistant(`w-${i}`, day2, { input: 2, output: 1, cost: 0.001 })],
        });
      }
    }, BACKGROUND_CONTEXT);

    const { daily: first } = await fixture.project.usageReport();
    assert.equal(first.length, 2);
    assert.equal(first[0]?.date, "2026-04-10");
    assert.equal(first[0]?.totalTokens, 150);
    assert.equal(first[0]?.turns, 1);

    assert.equal(first[1]?.date, "2026-04-11");
    assert.equal(first[1]?.input, 1040);
    assert.equal(first[1]?.output, 520);
    assert.equal(first[1]?.totalTokens, 1560);
    assert.equal(first[1]?.turns, 520);

    const docAfterFirst = await fixture.project.harness.snapshot(DailyUsageDoc, BACKGROUND_CONTEXT);
    const rootCursor1 = docAfterFirst?.cursors[String(fixture.project.root.id)] ?? 0;
    const workerCursor1 = docAfterFirst?.cursors[String(workerConvId)] ?? 0;
    assert.ok(rootCursor1 > 0);
    assert.ok(workerCursor1 >= 520);

    const recordedMinEntryIds: { convId: number; minEntryId: number | undefined }[] = [];
    const countingHarness = new Proxy(fixture.project.harness, {
      get(target, prop) {
        if (prop === "conversation") {
          return async (
            id: Parameters<typeof target.conversation>[0],
            ctx: Parameters<typeof target.conversation>[1],
          ) => {
            const conv = await target.conversation(id, ctx);
            if (!conv) return undefined;
            return new Proxy(conv, {
              get(cTarget, cProp) {
                if (cProp === "entries") {
                  return async (
                    query: Parameters<typeof cTarget.entries>[0],
                    limit: Parameters<typeof cTarget.entries>[1],
                    cursor: Parameters<typeof cTarget.entries>[2],
                    eCtx: Parameters<typeof cTarget.entries>[3],
                  ) => {
                    if (cursor === undefined) {
                      recordedMinEntryIds.push({ convId: id, minEntryId: query.minEntryId });
                    }
                    return cTarget.entries(query, limit, cursor, eCtx);
                  };
                }
                const val = Reflect.get(cTarget, cProp, cTarget);
                return typeof val === "function" ? val.bind(cTarget) : val;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const { daily: cached } = await projectUsage(
      countingHarness,
      fixture.project.root.id,
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(cached, first);
    assert.deepEqual(
      new Map(recordedMinEntryIds.map((r) => [r.convId, r.minEntryId])),
      new Map([
        [fixture.project.root.id, rootCursor1 + 1],
        [workerConvId, workerCursor1 + 1],
      ]),
    );

    await fixture.project.harness.commit(async (tx) => {
      await tx.appendEntry(AssistantEntry, fixture.project.root.id, {
        model: [makeAssistant("r2", day2, { input: 60, output: 40, cost: 0.02 })],
      });
      await tx.appendEntry(AssistantEntry, workerConvId, {
        model: [
          makeAssistant("w-next", day3, { input: 300, output: 100, cacheWrite: 50, cost: 0.05 }),
        ],
      });
    }, BACKGROUND_CONTEXT);

    const concurrentResults = await Promise.all(
      Array.from({ length: 4 }, () => fixture.project.usageReport()),
    );

    for (const { daily: buckets } of concurrentResults) {
      assert.equal(buckets.length, 3);
      assert.equal(buckets[0]?.date, "2026-04-10");
      assert.equal(buckets[0]?.totalTokens, 150);
      assert.equal(buckets[1]?.date, "2026-04-11");
      assert.equal(buckets[1]?.totalTokens, 1660);
      assert.equal(buckets[1]?.turns, 521);
      assert.equal(buckets[2]?.date, "2026-04-12");
      assert.equal(buckets[2]?.totalTokens, 450);
      assert.equal(buckets[2]?.turns, 1);
    }

    fixture.faux.setResponses(fauxResponses(() => fauxAssistantMessage("idle")));
    const reopened = await fixture.restart();
    const afterReopen = await reopened.usageReport();
    assert.deepEqual(afterReopen.daily, concurrentResults[0]?.daily);
  } finally {
    await fixture.close();
  }
});

test("one Ticket aggregates usage from every Worker without double counting daily entries", async () => {
  const fixture = await openTestProject({
    responses: fauxResponses(() => fauxAssistantMessage("done")),
  });
  const ledgerUsage = (input: number, output: number, cost: number) => ({
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  });
  try {
    const p = fixture.project;
    const a = await startTicket(p, { title: "Two usage Workers", prompt: "A1" });
    await waitFor(() => isProjectQuiet(p), "first Worker usage turn");
    const b = await routerSendTicket(p, a.id, { kind: "start", title: "Usage accounting" }, "B2");
    await waitFor(() => isProjectQuiet(p), "second Worker usage turn");
    await routerSendTicket(p, a.id, { kind: "start", title: "Follow-up usage" }, "C3");
    await waitFor(() => isProjectQuiet(p), "third Worker usage turn");

    const beforeTicket = await p.ticketUsage();
    const beforeTotals = beforeTicket[a.id];
    assert.ok(beforeTotals !== undefined);
    const beforeReport = await p.usageReport();
    await p.harness.commit(async (tx) => {
      const aDoc = await tx.doc(UsageDoc, workerConversationId(a.workerId));
      aDoc.models["test/worker-a"] = ledgerUsage(10, 4, 1);
      aDoc.tools["worker-a"] = ledgerUsage(2, 1, 2);
      const bDoc = await tx.doc(UsageDoc, workerConversationId(b.workerId));
      bDoc.models["test/worker-b"] = ledgerUsage(20, 6, 4);
      bDoc.tools["worker-b"] = ledgerUsage(5, 3, 8);
    }, BACKGROUND_CONTEXT);

    const afterTotals = (await p.ticketUsage())[a.id];
    assert.ok(afterTotals !== undefined);
    assert.equal(afterTotals.input - beforeTotals.input, 37);
    assert.equal(afterTotals.output - beforeTotals.output, 14);
    assert.equal(afterTotals.totalTokens - beforeTotals.totalTokens, 51);
    assert.equal(afterTotals.cost - beforeTotals.cost, 15);
    const afterReport = await p.usageReport();
    assert.equal(
      afterReport.byRole.worker.totalTokens - beforeReport.byRole.worker.totalTokens,
      51,
    );
    assert.equal(afterReport.byRole.worker.cost - beforeReport.byRole.worker.cost, 15);
    assert.equal(afterReport.usage.models["test/worker-a"]?.totalTokens, 14);
    assert.equal(afterReport.usage.models["test/worker-b"]?.totalTokens, 26);
    assert.equal(afterReport.usage.tools["worker-a"]?.totalTokens, 3);
    assert.equal(afterReport.usage.tools["worker-b"]?.totalTokens, 8);

    const timestamp = Date.UTC(2026, 4, 15, 12);
    await p.harness.commit(async (tx) => {
      for (const [workerId, text, input, output, cost] of [
        [a.workerId, "A usage 1", 100, 10, 1],
        [a.workerId, "A usage 2", 1, 1, 0],
        [b.workerId, "B usage", 200, 20, 2],
      ] as const) {
        await tx.appendEntry(AssistantEntry, workerConversationId(workerId), {
          model: [
            {
              ...fauxAssistantMessage(text, { timestamp }),
              usage: ledgerUsage(input, output, cost),
            },
          ],
        });
      }
    }, BACKGROUND_CONTEXT);
    const { daily } = await p.usageReport();
    const bucket = daily.find((item) => item.date === "2026-05-15");
    assert.deepEqual(bucket, {
      date: "2026-05-15",
      input: 301,
      output: 31,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 332,
      cost: 3,
      turns: 3,
    });
    assert.deepEqual((await p.usageReport()).daily, daily);
  } finally {
    await fixture.close();
  }
});

test("deleting a Ticket before reading usage retains each Worker's UTC day and cost", async () => {
  const fixture = await openTestProject({ config: { limits: { maxActiveWorkers: 0 } } });
  try {
    const p = fixture.project;
    await p.harness.commit(async (tx) => {
      for (let i = 0; i < 128; i++)
        await tx.createConversation({ ownership: { kind: "ownerless" } });
    }, BACKGROUND_CONTEXT);
    const first = await startTicket(p, { title: "Deleted Ticket", prompt: "W1" });
    const second = await routerSendTicket(p, first.id, { kind: "start", title: "Worker 2" }, "W2");
    await p.harness.commit(async (tx) => {
      for (const [worker, day, input] of [
        [first, 10, 200],
        [second, 11, 400],
      ] as const) {
        const id = workerConversationId(worker.workerId);
        const cost = input / 100;
        const usage = {
          input,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: input,
          cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
        };
        (await tx.doc(UsageDoc, id)).models["faux/faux-1"] = usage;
        await tx.appendEntry(AssistantEntry, id, {
          model: [
            { ...fauxAssistantMessage("work", { timestamp: Date.UTC(2026, 3, day) }), usage },
          ],
        });
      }
    }, BACKGROUND_CONTEXT);
    await p.tickets.closeWorker(first.id, first.workerId);
    await p.tickets.closeWorker(first.id, second.workerId);
    await waitForTicketWorkerCleanup(p, await p.tickets.get(first.id));
    assert.equal(await p.harness.snapshot(DailyUsageDoc, BACKGROUND_CONTEXT), undefined);
    await p.tickets.delete(first.id);
    const [report, other] = await Promise.all([p.usageReport(), p.usageReport()]);
    assert.deepEqual(other, report);
    const { daily } = report;
    assert.deepEqual(report.byRole.worker, { totalTokens: 600, cost: 6 });
    assert.deepEqual(
      daily.map(({ date, totalTokens, cost }) => [date, totalTokens, cost]),
      [
        ["2026-04-10", 200, 2],
        ["2026-04-11", 400, 4],
      ],
    );
    assert.deepEqual(await p.ticketUsage(), {});
    const restarted = await fixture.restart();
    assert.deepEqual(await restarted.usageReport(), report);
  } finally {
    await fixture.close();
  }
});
