import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { storageHasUnfinishedWork } from "../src/index.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  routerSendTicket,
  startTicket,
  waitFor,
  workerOf,
} from "./project-fixture.ts";
import { isWorkerCall, rootWorkerReplies } from "./task-fixture.ts";

test("storage failure on failure-notice commit recovers on reopen with explicit retry, ordered once across restarts", async (t) => {
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router noted.");
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      return text.includes("RETRY-AFTER-CRASH")
        ? reply("RECOVERED-ANSWER-99")
        : reply("", { stopReason: "error", errorMessage: "FATAL-BOOM-CRASH" });
    }),
  });
  const originalClose = f.storage.close.bind(f.storage);
  t.after(async () => {
    f.storage.close = originalClose;
    await f.close();
  });
  f.storage.close = async () => {};

  let injected = false;
  const originalCommit = f.storage.commit.bind(f.storage);
  f.storage.commit = async (batches, receive, context) => {
    if (
      !injected &&
      batches.some((batch) =>
        batch.some(
          (write) =>
            write.type === "submission" &&
            write.value.requestId?.startsWith("eevee.worker-failed:"),
        ),
      )
    ) {
      injected = true;
      throw new Error("injected storage failure on failure notice submission");
    }
    return originalCommit(batches, receive, context);
  };

  const a = await startTicket(f.project, { title: "CrashFail", prompt: "Initial doomed work." });
  await waitFor(() => injected, "failure-notice commit failure");
  assert.equal((await f.project.harness.closed).kind, "failed");
  assert.equal(await storageHasUnfinishedWork(f.storage, BACKGROUND_CONTEXT), true);

  const p = await f.restart();
  await routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "RETRY-AFTER-CRASH now");
  await waitFor(() => isProjectQuiet(p), "project quiet after explicit retry", 15_000);

  const delivered = await rootWorkerReplies(p);
  assert.deepEqual(
    delivered.map((r) => r.status),
    ["failed", "replied"],
  );
  assert.match(delivered[0]?.body ?? "", /FATAL-BOOM-CRASH/);
  assert.equal(delivered[1]?.body, "RECOVERED-ANSWER-99");
  const worker = await workerOf(p, a.id, a.workerId);
  assert.equal(worker.failure, undefined);
  assert.equal(worker.reply?.summary, "RECOVERED-ANSWER-99");
  assert.equal((await p.tickets.result(a.id, a.workerId)).text, "RECOVERED-ANSWER-99");
  assert.equal(worker.closedAt, undefined);

  const reopened = await f.restart();
  await waitFor(() => isProjectQuiet(reopened), "quiet after second reopen");
  assert.deepEqual(await rootWorkerReplies(reopened), delivered);
  assert.equal(await storageHasUnfinishedWork(f.storage, BACKGROUND_CONTEXT), false);
});

test("two back-to-back failures produce two ordered failure notices without overwrite or reopen duplicates", async (t) => {
  let failures = 0;
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx) => {
      if (!isWorkerCall(ctx)) return reply("Router noted.");
      failures++;
      return reply("", {
        stopReason: "error",
        errorMessage: failures === 1 ? "FIRST-FAIL-DETAIL" : "SECOND-FAIL-DETAIL",
      });
    }, 20),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "TwiceFail", prompt: "Fail first." });
  const convId = workerConversationId(a.workerId);
  await waitFor(async () => {
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    return live?.run === undefined && live?.runFailure !== undefined;
  }, "first runFailure recorded");

  await routerSendTicket(
    p,
    a.id,
    { kind: "send", workerId: a.workerId },
    "Fail again immediately.",
  );
  await waitFor(() => isProjectQuiet(p), "project quiet after second failure", 15_000);

  const delivered = await rootWorkerReplies(p);
  assert.deepEqual(
    delivered.map((r) => r.status),
    ["failed", "failed"],
  );
  assert.ok(delivered[0]?.body.includes("FIRST-FAIL-DETAIL"), delivered[0]?.body);
  assert.ok(delivered[1]?.body.includes("SECOND-FAIL-DETAIL"), delivered[1]?.body);
  assert.match((await workerOf(p, a.id, a.workerId)).failure?.detail ?? "", /SECOND-FAIL-DETAIL/);

  const reopened = await f.restart();
  await waitFor(() => isProjectQuiet(reopened), "quiet after reopen", 15_000);
  assert.deepEqual(await rootWorkerReplies(reopened), delivered);
});
