import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BackgroundTaskId, parseNoticeData, type WorkerReplyNoticeData } from "@eevee/protocol";
import type { ProjectHandle } from "../src/index.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { newRouterTask } from "./project-fixture.ts";

export function isWorkerCall(ctx: TranscriptContext): boolean {
  const system = ctx.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee Worker");
}

export function isRouterCall(ctx: TranscriptContext): boolean {
  const system = ctx.messages[0];
  return system?.role === "system" && getSystemMessageText(system).includes("Eevee's Router");
}

export async function rootWorkerReplies(project: ProjectHandle): Promise<WorkerReplyNoticeData[]> {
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

export async function injectTaskResult(
  project: ProjectHandle,
  conversationId: ConversationId,
  marker: string,
  requestId = `test.task.${marker}`,
) {
  const conversation = await project.harness.conversation(conversationId, BACKGROUND_CONTEXT);
  assert.ok(conversation);
  await project.harness.commit(
    (tx) =>
      deliverTaskCompletionInTx(tx, conversation, {
        conversationId,
        content: `Background task completed. ${marker}`,
        requestId,
        data: {
          taskId: BackgroundTaskId.from(newRouterTask()),
          command: `echo ${marker}`,
          status: "completed",
          exitCode: 0,
        },
      }),
    BACKGROUND_CONTEXT,
  );
}
