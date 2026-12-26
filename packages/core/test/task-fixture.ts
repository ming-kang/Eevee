import assert from "node:assert/strict";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  defineExtension,
  GenerationTask,
  hook,
} from "@earendil-works/pi-durable";
import { BackgroundTaskId, parseNoticeData, type WorkerReplyNoticeData } from "@eevee/protocol";
import type { ProjectHandle } from "../src/index.ts";
import type { McpToolSource } from "../src/mcp-source.ts";
import { deliverTaskCompletionInTx } from "../src/task-events.ts";
import { newRouterTask } from "./project-fixture.ts";

export function holdWorkerAfterRun() {
  const entered = Promise.withResolvers<ConversationId>();
  const release = Promise.withResolvers<void>();
  const extension = defineExtension({
    name: "test.hold-after-run",
    hooks: [
      hook(GenerationTask, {
        async afterRun(_summary, api, context) {
          entered.resolve(api.conversationId);
          const abort = () => release.resolve();
          context.abortSignal?.addEventListener("abort", abort, { once: true });
          await release.promise;
          context.abortSignal?.removeEventListener("abort", abort);
          return { tasks: [] };
        },
      }),
    ],
  });
  const mcp: McpToolSource = {
    bindRegistry(registry) {
      registry.install(extension);
      return () => {};
    },
    extensionNamesFor: (role) => (role === "worker" ? [extension.name] : []),
    subscribe: () => () => {},
  };
  return { mcp, entered: entered.promise, release: release.resolve };
}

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
