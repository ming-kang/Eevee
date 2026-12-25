import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  getSystemMessageText,
  fauxAssistantMessage as reply,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type ConversationId, LiveDoc, type LiveState } from "@earendil-works/pi-durable";
import { parseNoticeData } from "@eevee/protocol";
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

function isWorkerModelCall(context: TranscriptContext): boolean {
  const system = context.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
}

for (const mode of ["task-result", "user-steer"] as const) {
  test(`input in post-answer afterRun window reports both answers once (${mode})`, async (t) => {
    const secondMarker = `SECOND-WINDOW-${mode}`;
    const f = await openTestProject({
      responses: fauxResponses((ctx: TranscriptContext) => {
        if (!isWorkerModelCall(ctx)) return reply("Router noted.");
        const last = lastNonSystem(ctx);
        const text = last ? messageText(last) : "";
        if (last?.role === "user" && text.includes(secondMarker))
          return reply(`SECOND_ANSWER_${mode}`);
        if (text.endsWith("Start window work.")) return reply(`FIRST_ANSWER_${mode}`);
        return reply("Fallback answer.");
      }, 30),
    });
    t.after(() => f.close());
    const p = f.project;
    let convId: ConversationId | undefined;
    let triggered = false;
    const observation = p.harness.observeCommits({
      end: () => undefined,
      advance: ({ changes }) => {
        if (triggered || convId === undefined) return;
        for (const change of changes) {
          if (
            change.type !== "document" ||
            change.kind !== "change" ||
            change.record.kind !== LiveDoc.definition.kind ||
            change.conversationId !== convId
          )
            continue;
          const live = change.value as LiveState;
          if (live.run !== undefined && live.run.inputs.length === 0) {
            triggered = true;
            const target = change.conversationId;
            queueMicrotask(() => {
              void (async () => {
                if (mode === "task-result") {
                  const conversation = await p.harness.conversation(target, BACKGROUND_CONTEXT);
                  assert.ok(conversation);
                  await p.harness.commit(
                    (tx) =>
                      deliverTaskCompletionInTx(tx, conversation, {
                        conversationId: target,
                        content: `Background task completed. ${secondMarker}`,
                        requestId: `test.window.${mode}`,
                        data: {
                          taskId: 1 as never,
                          command: "echo window",
                          status: "completed",
                          exitCode: 0,
                        },
                      }),
                    BACKGROUND_CONTEXT,
                  );
                } else {
                  await routerSendTicket(p, ticketId, { kind: "send", workerId }, secondMarker);
                }
              })();
            });
          }
        }
      },
    });
    t.after(() => observation.detach());

    const started = await startTicket(p, { title: "Window", prompt: "Start window work." });
    const workerId = started.workerId;
    const ticketId = started.id;
    convId = workerConversationId(workerId);

    await waitFor(() => triggered, "afterRun window trigger", 10_000);
    await waitFor(
      async () => (await p.tickets.result(ticketId, workerId)).text === `SECOND_ANSWER_${mode}`,
      "second reply settled",
      10_000,
    );
    await waitFor(() => isProjectQuiet(p), "project quiet after window", 10_000);
    observation.detach();

    const rootItems = (
      await p.root.entries({ order: "ascending" }, 300, undefined, BACKGROUND_CONTEXT)
    ).items;
    const replyBodies = rootItems.flatMap((entry) => {
      const data = parseNoticeData(entry.data);
      return data?.type === "worker_replies" ? data.replies.map((r) => r.body) : [];
    });
    assert.equal(replyBodies.filter((body) => body.includes(`FIRST_ANSWER_${mode}`)).length, 1);
    assert.equal(replyBodies.filter((body) => body.includes(`SECOND_ANSWER_${mode}`)).length, 1);
    await waitFor(
      async () => (await p.tickets.get(ticketId)).workers[0]?.activity === "idle",
      "worker activity idle",
    );
  });
}
