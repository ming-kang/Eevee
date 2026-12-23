import { contentText, isRecoverableLength } from "@earendil-works/pi-ai";
import {
  defineTask,
  GenerationTask,
  hook,
  hookTask,
  InboxDoc,
  LiveDoc,
} from "@earendil-works/pi-durable";
import { REPLY_RECOVERY_ENTRY_KIND } from "@eevee/protocol";

const completed = { status: "terminal", outcome: { status: "completed", result: null } } as const;

// Pi records an `onYield` continuation as a user message, so recovery admits its own entry kind.
export const replyRecoveryTask = defineTask<
  { reason: "truncated" | "empty" },
  { phase: "retry" },
  null
>({
  name: "eevee.reply-recovery",
  version: 1,
  initial: () => ({ phase: "retry" }),
  phases: {
    retry: async (task, runtime, context) => {
      const id = runtime.conversationId;
      const conversation = await runtime.conversation(id, context);
      await runtime.commit(async (tx) => {
        const { run } = await tx.doc(LiveDoc, id);
        const inbox = await tx.doc(InboxDoc, id);
        if (
          !conversation ||
          !run?.yield ||
          inbox.items.some((item) => item.mode !== "write" || item.entry.head === "self")
        ) {
          return completed;
        }
        for (const input of run.inputs) {
          const placed = await tx.submission(input);
          if (placed?.type !== "input" || placed.status !== "placed") continue;
          if ((await tx.entry(placed.entry))?.kind === REPLY_RECOVERY_ENTRY_KIND) return completed;
        }
        await conversation.admit(tx, {
          type: "input",
          whenBusy: "steer",
          entry: { kind: REPLY_RECOVERY_ENTRY_KIND, data: { reason: task.input.reason } },
          content: `The previous reply was ${task.input.reason}. Continue from the work already done and give a concise, self-contained final answer. Do not repeat successful tool actions.`,
        });
        return completed;
      }, context);
    },
  },
  abort: async (_task, runtime, context) =>
    runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted" } }) as const,
      context,
    ),
});

export const replyRecoveryHook = hook(GenerationTask, {
  onYield(answer, api) {
    if (answer.stopReason === "length") {
      const model = api.models.getModel(answer.provider, answer.model);
      if (!model || !isRecoverableLength(answer, model.maxTokens)) return undefined;
    } else if (contentText(answer.content).trim()) {
      return undefined;
    }
    const reason: "truncated" | "empty" = answer.stopReason === "length" ? "truncated" : "empty";
    return { kind: "tasks", tasks: [hookTask(replyRecoveryTask, { reason })] };
  },
});
