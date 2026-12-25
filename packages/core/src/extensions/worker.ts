import { contentText } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  GenerationTask,
  hook,
  hookTask,
  InboxDoc,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import { lit, obj, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { WorkerId } from "@eevee/protocol";
import { WorkerRunDoc } from "../docs.ts";
import { workerHistoryTool } from "../history/worker.ts";
import { logOperation } from "../operational-log.ts";
import type { ProjectConfig } from "../project-config.ts";
import {
  composeRoleInstructions,
  DEFAULT_WORKER_INSTRUCTIONS,
  WORKER_EXTENSION,
  WORKER_PREAMBLE,
} from "../roles.ts";
import { WorkerReply, workerSendMessage } from "../ticket-ops.ts";
import { workerInTx } from "../ticket-store.ts";
import { readWorkerEdits } from "../worker-edits.ts";
import { finishWorkerRunInTx } from "../worker-report.ts";
import { wrapUniversalRead } from "./router-read.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

export function createWorkerExtension(deps: { readonly config: () => ProjectConfig }) {
  const askRouterTool = withToolPromptMeta(
    defineTool({
      name: "ask_router",
      replay: "safe",
      description:
        "Ask the Router a question and wait for its answer in this conversation. Do not poll after calling.",
      parameters: obj({
        question: str({
          minLength: 1,
          description: "Question for the Router, with the context needed to answer.",
        }),
      }),
      structuredOutputSchema: obj({ answered: lit(true) }),
      execute: async ({ question }, api, context) => {
        if (api.wake?.reason === "signal") return toolResult("Reply received.", { answered: true });
        if (!question.trim()) return toolErrorResult("Ask a non-empty question.");
        try {
          await workerSendMessage(api, question.trim(), context);
          return { kind: "sleep" as const, signals: [WorkerReply.key("answer")] };
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Ask the Router a question and pause until it replies" },
  );

  const replyTask = defineTask<{ answer: EntryId; first: EntryId }, { phase: "deliver" }, null>({
    name: "eevee.ticket-report",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        const answer = await runtime.entry(task.input.answer, context);
        const message = answer?.model?.find((entry) => entry.role === "assistant");
        const report = message?.role === "assistant" ? contentText(message.content).trim() : "";
        const editedPaths = await readWorkerEdits((cursor) =>
          runtime.entries(
            {
              minEntryId: task.input.first,
              maxEntryId: task.input.answer,
              order: "ascending",
            },
            64,
            cursor,
            context,
          ),
        );
        const settled: { ticketId: string; workerId: string; outcome: "replied" | "failed" }[] = [];
        await runtime.commit(async (tx) => {
          const completed = {
            status: "terminal",
            outcome: { status: "completed", result: null },
          } as const;
          const owner = await workerInTx(tx, WorkerId.from(runtime.conversationId));
          if (!owner || owner.worker.closedAt !== undefined) return completed;
          const { ticket, worker } = owner;
          const state = await tx.doc(WorkerRunDoc, runtime.conversationId);
          if (editedPaths.length) {
            state.editedPaths = [...new Set([...(state.editedPaths ?? []), ...editedPaths])].sort();
          }
          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          if (state.queue !== undefined || inbox.items.some((item) => item.mode !== "write")) {
            return completed;
          }
          const outcome = await finishWorkerRunInTx(tx, ticket, worker, state, {
            outcome: "answered",
            text: report,
            entryId: task.input.answer,
            truncated: message?.stopReason === "length",
          });
          if (outcome) settled.push({ ticketId: ticket.id, workerId: worker.id, outcome });
          return completed;
        }, context);
        for (const item of settled) {
          logOperation(`worker.${item.outcome}`, {
            ticketId: item.ticketId,
            workerId: item.workerId,
          });
        }
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted" } }) as const,
        context,
      );
    },
  });

  return defineExtension({
    name: WORKER_EXTENSION,
    tools: [workerHistoryTool, askRouterTool],
    sections: [
      section("project", () => {
        const { title, workspaces } = deps.config();
        return [`Project: ${title}`, "Workspaces:", ...workspaces.map((dir) => `- ${dir}`)].join(
          "\n",
        );
      }),
      section("worker-role", () =>
        composeRoleInstructions(DEFAULT_WORKER_INSTRUCTIONS, deps.config().workerInstructions),
      ),
      section("shared-instructions", () => deps.config().sharedInstructions?.trim() || undefined),
    ],
    wraps: [
      wrapUniversalRead(() => deps.config().genui !== false),
      wrapSection("preamble", (base) => ({ ...base, render: () => WORKER_PREAMBLE })),
    ],
    tasks: [replyTask],
    hooks: [
      hook(GenerationTask, {
        afterRun: (run) => ({
          tasks: [hookTask(replyTask, { answer: run.answer, first: run.first })],
        }),
      }),
    ],
  });
}
