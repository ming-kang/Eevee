import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  getSystemMessageText,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import { BackgroundTaskId, parseNoticeData, TASK_NOTIFICATION_ENTRY_KIND } from "@eevee/protocol";
import { WorkerRunDoc } from "../src/docs.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { workerConversationId } from "../src/ticket-workers.ts";
import {
  fauxResponses,
  isProjectQuiet,
  lastNonSystem,
  messageText,
  openTestProject,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

for (const mode of ["followUp", "user-steer"] as const) {
  test(`task completion in replyTask->endAnsweredRun window (${mode}) settles second reply once without early slot release or duplicate first reply`, async (t) => {
    let runStartedAtInSecondModelCall: number | undefined;
    let convId: ConversationId;

    const f = await openTestProject({
      responses: fauxResponses(async (ctx: TranscriptContext) => {
        const system = ctx.messages[0];
        const isWorker =
          system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (!isWorker) return reply("Router noted.");
        if (text.endsWith("Start window work.")) return reply("FIRST_ANSWER");
        if (text.includes("SECOND_INPUT_MARKER")) {
          const state = await f.project.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
          runStartedAtInSecondModelCall = state?.runStartedAt;
          return reply("SECOND_TASK_ANSWER");
        }
        return reply("UNEXPECTED_REPLY");
      }, 30),
    });
    t.after(() => f.close());

    const p = f.project;
    let sawRunStarted = false;
    let triggered = false;
    const windowReached = Promise.withResolvers<void>();
    const observation = p.harness.observeCommits({
      end: () => {},
      advance: ({ changes }) => {
        for (const change of changes) {
          if (
            change.type !== "document" ||
            change.kind !== "change" ||
            change.record.kind !== WorkerRunDoc.definition.kind
          )
            continue;
          const value = change.value as { runStartedAt?: number; reportedAnswerEntryId?: number };
          if (value?.runStartedAt !== undefined) sawRunStarted = true;
          const settled =
            value?.reportedAnswerEntryId !== undefined ||
            (sawRunStarted && value?.runStartedAt === undefined);
          if (!triggered && settled) {
            triggered = true;
            windowReached.resolve();
          }
        }
      },
    });
    t.after(() => observation.detach());

    const a = await startTicket(p, { title: "Window", prompt: "Start window work." });
    const workerId = a.workerId;
    convId = workerConversationId(workerId);

    await windowReached.promise;
    observation.detach();

    const conversation = await p.harness.conversation(convId, BACKGROUND_CONTEXT);
    assert.ok(conversation);
    const isSteer = mode === "user-steer";
    let inExactWindow = false;
    await p.harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, convId);
      const state = await tx.doc(WorkerRunDoc, convId);
      inExactWindow =
        live.run !== undefined &&
        (state.reportedAnswerEntryId !== undefined || state.runStartedAt === undefined);
      await deliverTaskCompletionInTx(tx, conversation, {
        conversationId: convId,
        content: isSteer
          ? "Background task task-1 was cancelled by the user. SECOND_INPUT_MARKER"
          : "Background task task-1 completed with code 0. SECOND_INPUT_MARKER",
        requestId: `test.window.${mode}`,
        data: isSteer
          ? {
              taskId: BackgroundTaskId.from(1),
              command: "echo window",
              status: "cancelled",
              cancelReason: "user",
            }
          : {
              taskId: BackgroundTaskId.from(1),
              command: "echo window",
              status: "completed",
              exitCode: 0,
            },
      });
      assert.ok(
        (await tx.doc(LiveDoc, convId)).run !== undefined || inExactWindow,
        "injected while first run still open",
      );
    }, BACKGROUND_CONTEXT);
    assert.ok(inExactWindow, "injection landed in exact post-replyTask pre-endAnsweredRun window");

    await waitFor(
      async () => (await p.tickets.result(a.id, workerId)).text === "SECOND_TASK_ANSWER",
      "second reply settled after late followUp/steer",
    );
    await waitFor(() => isProjectQuiet(p), "project quiet after window");

    assert.ok(runStartedAtInSecondModelCall !== undefined, "slot held while second turn generates");
    const finalRun = await p.harness.snapshot(WorkerRunDoc, convId, BACKGROUND_CONTEXT);
    assert.equal(finalRun?.runStartedAt, undefined, "slot released after second run ends");
    await waitFor(
      async () => (await p.tickets.get(a.id)).workers[0]?.activity === "idle",
      "worker idle after run end",
    );

    const { items: rootItems } = await p.root.entries(
      { order: "ascending" },
      300,
      undefined,
      BACKGROUND_CONTEXT,
    );
    const replyNotices = rootItems.flatMap((entry) => {
      const data = parseNoticeData(entry.data);
      return data?.type === "worker_replies" ? data.replies : [];
    });
    assert.equal(
      replyNotices.filter((notice) => notice.body.includes("FIRST_ANSWER")).length,
      1,
      "first reply reported to Router exactly once",
    );
    assert.equal(
      replyNotices.filter((notice) => notice.body.includes("SECOND_TASK_ANSWER")).length,
      1,
      "second reply reported to Router exactly once",
    );

    const { items: workerEntries } = await p.tickets.entries(
      a.id,
      workerId,
      { order: "ascending" },
      100,
    );
    assert.equal(
      workerEntries.filter((entry) => entry.kind === TASK_NOTIFICATION_ENTRY_KIND).length,
      1,
    );
  });
}
