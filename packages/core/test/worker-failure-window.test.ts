import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  getSystemMessageText,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { BackgroundTaskId, parseNoticeData } from "@eevee/protocol";
import { WorkerWakeQueueDoc } from "../src/docs.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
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
} from "./project-fixture.ts";

function isWorkerCtx(ctx: TranscriptContext): boolean {
  const system = ctx.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
}

test("unrecovered runFailure survives repeated task results and explicit send resumes once seeing them", async (t) => {
  let taskDrivenRuns = 0;
  let sawTaskTailOnLaterRetry = false;
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx: TranscriptContext) => {
      const last = lastNonSystem(ctx);
      const text = last ? messageText(last) : "";
      if (!isWorkerCtx(ctx)) return reply("Router noted.");
      if (text.endsWith("Fail initial work.")) {
        return reply("", { stopReason: "error", errorMessage: "injected provider failure" });
      }
      if (text.includes("LATE EXPLICIT RETRY")) {
        sawTaskTailOnLaterRetry =
          ctx.messages.some(
            (m) => m.role === "user" && messageText(m).includes("BG_RESULT_ALPHA"),
          ) &&
          ctx.messages.some((m) => m.role === "user" && messageText(m).includes("BG_RESULT_BETA"));
        return reply("LATE_RETRY_REPLY");
      }
      taskDrivenRuns++;
      return reply("SHOULD_NOT_AUTO_RUN");
    }, 30),
  });
  t.after(() => f.close());
  sawTaskTailOnLaterRetry = false;
  const p = f.project;
  const a = await startTicket(p, { title: "FailTask", prompt: "Fail initial work." });
  const convId = workerConversationId(a.workerId);
  await waitFor(async () => {
    const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    return live?.run === undefined && live?.runFailure !== undefined;
  }, "runFailure recorded");
  await waitFor(
    async () => (await p.tickets.get(a.id)).workers[0]?.failure !== undefined,
    "worker failure field",
  );

  const conversation = await p.harness.conversation(convId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  for (const [i, marker] of ["BG_RESULT_ALPHA", "BG_RESULT_BETA"].entries()) {
    await p.harness.commit(
      (tx) =>
        deliverTaskCompletionInTx(tx, conversation, {
          conversationId: convId,
          content: `Background task result ${marker}`,
          requestId: `test.failure-window.${i}`,
          data: {
            taskId: BackgroundTaskId.from(i + 1),
            command: `echo ${marker}`,
            status: "completed",
            exitCode: 0,
          },
        }),
      BACKGROUND_CONTEXT,
    );
  }
  await p.settled();
  await new Promise((r) => setTimeout(r, 150));
  await p.settled();

  const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
  assert.notEqual(live?.runFailure, undefined, "runFailure not deleted by failure notice");
  assert.equal(live?.run, undefined);
  assert.equal(taskDrivenRuns, 0);
  assert.equal((await p.harness.snapshot(WorkerWakeQueueDoc, BACKGROUND_CONTEXT))?.items.length, 0);

  const rootItems = (
    await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
  ).items;
  const failedNotices = rootItems.flatMap((entry) => {
    const data = parseNoticeData(entry.data);
    return data?.type === "worker_replies"
      ? data.replies.filter((r) => r.workerId === a.workerId && r.status === "failed")
      : [];
  });
  assert.equal(failedNotices.length, 1, "failure notice sent once");

  await routerSendTicket(p, a.id, { kind: "send", workerId: a.workerId }, "LATE EXPLICIT RETRY");
  await waitFor(
    async () => (await p.tickets.result(a.id, a.workerId)).text === "LATE_RETRY_REPLY",
    "retry reply",
  );
  assert.equal(sawTaskTailOnLaterRetry, true);
  assert.equal(taskDrivenRuns, 0);
  assert.equal((await p.tickets.get(a.id)).workers[0]?.failure, undefined);
  const after = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(after?.runFailure, undefined, "new run cleared runFailure via pi startRun");
});

test("a failed Worker submission is reported once and leaves LiveDoc.runFailure for pi", async (t) => {
  let workerModelCalls = 0;
  const f = await openTestProject({
    project: { settings: { retry: { enabled: false } } },
    responses: fauxResponses((ctx) => {
      if (isWorkerCtx(ctx)) {
        workerModelCalls++;
        if (workerModelCalls === 1) return reply("Initial calm reply.");
        return reply("", { stopReason: "error", errorMessage: "persisted synthetic failure" });
      }
      return reply("Noted.");
    }),
  });
  t.after(() => f.close());
  const p = f.project;
  const a = await startTicket(p, { title: "InjectFail", prompt: "Start fine." });
  await waitFor(() => isProjectQuiet(p), "initial reply");
  const convId = workerConversationId(a.workerId);
  await routerSendTicket(
    p,
    a.id,
    { kind: "send", workerId: a.workerId },
    "Trigger synthetic failure",
  );
  await waitFor(
    async () =>
      (await p.tickets.get(a.id)).workers[0]?.failure?.detail === "persisted synthetic failure",
    "scheduler settled failure",
  );
  const callsBefore = workerModelCalls;
  await p.settled();
  await new Promise((r) => setTimeout(r, 150));
  const live = await p.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
  assert.equal(live?.runFailure?.detail, "persisted synthetic failure");
  assert.equal(workerModelCalls, callsBefore, "failure notice to Root did not rerun Worker");
  const rootItems = (
    await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
  ).items;
  const failed = rootItems.flatMap((e) => {
    const d = parseNoticeData(e.data);
    return d?.type === "worker_replies"
      ? d.replies.filter((r) => r.status === "failed" && r.workerId === a.workerId)
      : [];
  });
  assert.equal(failed.length, 1);
});
