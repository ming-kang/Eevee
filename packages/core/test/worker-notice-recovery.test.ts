import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { Storage } from "@earendil-works/pi-durable";
import { parseNoticeData, type WorkerReplyNoticeData } from "@eevee/protocol";
import { NOTICE_ENTRY_KIND } from "../src/docs.ts";
import { type ProjectHandle, storageHasUnfinishedWork } from "../src/index.ts";
import { admitNotice } from "../src/notice.ts";
import {
  fauxResponses,
  isProjectQuiet,
  openTestProject,
  routerCloseWorker,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

async function deliveredReplies(project: ProjectHandle): Promise<WorkerReplyNoticeData[]> {
  const { items } = await project.root.entries(
    { order: "ascending" },
    500,
    undefined,
    BACKGROUND_CONTEXT,
  );
  return items.flatMap((entry) => {
    const data = parseNoticeData(entry.data);
    return data?.type === "worker_replies" ? data.replies : [];
  });
}

test("root.admit requestId dedupes worker reply notices across commits and restart", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses(() => reply("Noted by router.")),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "Once", prompt: "Produce once." });
  await waitFor(() => isProjectQuiet(p), "initial quiet");

  const rootHandle = await p.harness.conversation(p.root.id, BACKGROUND_CONTEXT);
  assert.ok(rootHandle);
  for (let i = 0; i < 2; i++) {
    await p.harness.commit(async (tx) => {
      await admitNotice(tx, rootHandle, {
        content: "[Worker reply] Duplicate guard check",
        data: {
          type: "worker_replies",
          replies: [
            {
              ticketId: a.id,
              workerId: a.workerId,
              workerTitle: "Once",
              title: "Once",
              status: "replied",
              body: "Duplicate guard body",
              answerEntryId: 1,
              editedPaths: [],
            },
          ],
        },
        requestId: "eevee.test-fixed-worker-answer",
      });
    }, BACKGROUND_CONTEXT);
  }
  await p.root.waitForIdle(BACKGROUND_CONTEXT);
  await p.settled();

  const reopened = await f.restart();
  await reopened.settled();
  const rootEntries = (
    await reopened.root.entries({ order: "ascending" }, 500, undefined, BACKGROUND_CONTEXT)
  ).items;
  const matching = rootEntries.filter(
    (entry) =>
      entry.kind === NOTICE_ENTRY_KIND &&
      JSON.stringify(entry.model).includes("Duplicate guard check"),
  );
  assert.equal(matching.length, 1, "same requestId produced exactly one root notice entry");
});

test("an unreported answer survives storage failure and is delivered exactly once on reopen", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) =>
      JSON.stringify(ctx.messages[0]).includes("Worker")
        ? reply("CRASH-SAFE-REPORT")
        : reply("Router noted."),
    ),
    project: { settings: { retry: { enabled: false } } },
  });
  let backingStorage: Storage | undefined;
  let originalClose: Storage["close"] | undefined;
  t.after(async () => {
    if (backingStorage && originalClose) backingStorage.close = originalClose;
    await f.close();
  });
  let failReportCommit = false;
  let failedWrites = 0;
  await f.restart(async (storage: Storage) => {
    backingStorage = storage;
    const originalCommit = storage.commit.bind(storage);
    storage.commit = async (batches, receive, context) => {
      if (
        failReportCommit &&
        batches.some((batch) =>
          batch.some(
            (write) =>
              write.type === "submission" &&
              write.value.requestId?.startsWith("eevee.worker-answer:"),
          ),
        )
      ) {
        failReportCommit = false;
        failedWrites++;
        throw new Error("injected storage failure before reply notice commit");
      }
      return originalCommit(batches, receive, context);
    };
  });
  assert.ok(backingStorage);
  originalClose = backingStorage.close.bind(backingStorage);
  backingStorage.close = async () => {};
  failReportCommit = true;

  await startTicket(f.project, { title: "CrashOnce", prompt: "Report after crash." });
  const sessionEnd = await f.project.harness.closed;
  assert.equal(sessionEnd.kind, "failed");
  assert.equal(failedWrites, 1);
  assert.equal(await storageHasUnfinishedWork(backingStorage, BACKGROUND_CONTEXT), true);

  const reopened = await f.restart();
  await waitFor(
    async () =>
      (await deliveredReplies(reopened)).filter((r) => r.body.includes("CRASH-SAFE-REPORT"))
        .length === 1,
    "reply delivered once after reopen",
    15_000,
  );
  await reopened.settled();
  await reopened.root.waitForIdle(BACKGROUND_CONTEXT);
  assert.equal(
    (await deliveredReplies(reopened)).filter((r) => r.body.includes("CRASH-SAFE-REPORT")).length,
    1,
  );
});

test("closing a Worker before its answer commits suppresses its reply notice", async (t) => {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const f = await openTestProject({
    responses: fauxResponses(async (ctx) => {
      const isWorker = ctx.messages.some(
        (m) => m.role === "system" && JSON.stringify(m).includes("Eevee Worker"),
      );
      if (isWorker) {
        entered.resolve();
        await gate.promise;
      }
      return reply("Late closed report.");
    }),
  });
  t.after(async () => {
    gate.resolve();
    await f.close();
  });
  const p = f.project;
  const a = await startTicket(p, { title: "ClosedSilent", prompt: "Work briefly." });
  await entered.promise;
  await routerCloseWorker(p, a.workerId, { stopTasks: true });
  gate.resolve();
  const convId = a.workerId;
  await waitFor(async () => {
    const worker = (await p.tickets.get(a.id)).workers.find((w) => w.id === convId);
    return worker?.closedAt !== undefined;
  }, "worker closed");
  await p.settled();
  await new Promise((r) => setTimeout(r, 150));
  await p.settled();
  const replies = await deliveredReplies(p);
  assert.equal(replies.filter((r) => r.workerId === a.workerId).length, 0);
});
