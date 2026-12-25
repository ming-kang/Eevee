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
  ROOT_CONVERSATION_ID,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import { lit, obj, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  REPLY_RECOVERY_ENTRY_KIND,
  ticketTitle,
  WorkerId,
  type WorkerReplyNoticeData,
} from "@eevee/protocol";
import { dateSection } from "../date-anchor.ts";
import { NoticeEntry, WorkerRunDoc } from "../docs.ts";
import { ProjectError } from "../errors.ts";
import { workerHistoryTool } from "../history/worker.ts";
import { workerReplyNotice } from "../notice.ts";
import { logOperation } from "../operational-log.ts";
import type { ProjectConfig } from "../project-config.ts";
import {
  composeRoleInstructions,
  DEFAULT_WORKER_INSTRUCTIONS,
  WORKER_EXTENSION,
  WORKER_PREAMBLE,
} from "../roles.ts";
import { WorkerReply } from "../ticket-ops.ts";
import { summarizeReplyText } from "../ticket-results.ts";
import { touchTicket, workerInTx } from "../ticket-store.ts";
import type { WorkerCleanupTask } from "../worker-cleanup.ts";
import { readWorkerEdits } from "../worker-edits.ts";
import { clipWorkerReportBody, failureNoticeBody } from "../worker-report.ts";
import { wrapUniversalRead } from "./router-read.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

export function createWorkerExtension(deps: {
  readonly config: () => ProjectConfig;
  readonly workerCleanupTask?: WorkerCleanupTask;
}) {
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
        if (api.wake?.reason === "signal") {
          const signal = await api.readSignal(WorkerReply, "answer", context);
          if (signal?.kind === "value") return toolResult(signal.value, { answered: true });
          return toolErrorResult("Router answer signal is missing.");
        }
        const trimmed = question.trim();
        if (!trimmed) return toolErrorResult("Ask a non-empty question.");
        try {
          const root = await api.conversation(ROOT_CONVERSATION_ID, context);
          if (!root) throw new ProjectError("not_ready", "Router is not available.");
          await api.commit(async (tx) => {
            const owner = await workerInTx(tx, WorkerId.from(api.conversationId));
            if (!owner || owner.worker.closedAt !== undefined)
              throw new ProjectError(
                "invalid_request",
                "This Worker is closed or not bound to a Ticket.",
              );
            const state = await tx.doc(WorkerRunDoc, api.conversationId);
            if (state.question && state.question.taskId !== api.taskId)
              throw new ProjectError(
                "ticket_busy",
                "Wait for the pending reply before asking another question.",
              );
            const { ticket, worker } = owner;
            const data = {
              type: "ticket_message" as const,
              body: trimmed,
              ticketId: ticket.id,
              workerId: worker.id,
            };
            await root.admit(tx, {
              type: "input",
              whenBusy: "followUp",
              onAbort: "keep",
              requestId: `eevee.ticket.message:${api.taskId}`,
              content: `[Worker question: ${worker.id} on ${ticket.id} · waiting for reply via worker send] ${worker.title}\n\n${trimmed}`,
              entry: { kind: NoticeEntry.kind, data },
            });
            state.question = { taskId: api.taskId, text: trimmed };
            touchTicket(ticket);
          }, context);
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
        const completed = {
          status: "terminal",
          outcome: { status: "completed", result: null },
        } as const;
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
        const root = await runtime.conversation(ROOT_CONVERSATION_ID, context);
        if (!root) throw new Error("Router conversation is unavailable");
        const logged: { ticketId: string; workerId: string; outcome: "replied" | "failed" }[] = [];
        await runtime.commit(async (tx) => {
          const owner = await workerInTx(tx, WorkerId.from(runtime.conversationId));
          if (!owner || owner.worker.closedAt !== undefined) return completed;
          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          if (
            inbox.items.some(
              (item) => item.mode !== "write" && item.entry?.kind === REPLY_RECOVERY_ENTRY_KIND,
            )
          )
            return completed;
          const { ticket, worker } = owner;
          const failed =
            message?.stopReason === "length"
              ? {
                  reason: "truncated_reply",
                  detail: "The Worker response reached its output limit.",
                }
              : !report
                ? {
                    reason: "empty_reply",
                    detail: "The Worker returned no reply text.",
                  }
                : undefined;
          if (!failed && worker.reply?.entryId === task.input.answer) return completed;
          const requestId = `eevee.worker-answer:${task.input.answer}`;
          if (await tx.submissionByRequest(root.id, requestId)) return completed;
          const noticeData: WorkerReplyNoticeData = {
            body: clipWorkerReportBody(
              failed ? failureNoticeBody(failed.reason, failed.detail) : report,
            ),
            ticketId: ticket.id,
            status: failed ? "failed" : "replied",
            workerId: worker.id,
            workerTitle: worker.title,
            title: ticketTitle(ticket.content) || "Untitled",
            ...(failed ? {} : { answerEntryId: task.input.answer }),
            editedPaths: [...editedPaths],
          };
          const notice = workerReplyNotice([noticeData]);
          await root.admit(tx, {
            type: "input",
            whenBusy: "followUp",
            onAbort: "keep",
            requestId,
            content: notice.content,
            entry: {
              kind: NoticeEntry.kind,
              data: notice.data,
            },
          });
          const at = Date.now();
          if (failed) {
            worker.failure = { ...failed };
          } else {
            const summary = summarizeReplyText(report);
            worker.reply = {
              entryId: task.input.answer,
              ...(summary ? { summary } : {}),
            };
            delete worker.failure;
          }
          touchTicket(ticket, at);
          logged.push({
            ticketId: ticket.id,
            workerId: worker.id,
            outcome: failed ? "failed" : "replied",
          });
          return completed;
        }, context);
        for (const entry of logged) {
          logOperation(`worker.${entry.outcome}`, {
            ticketId: entry.ticketId,
            workerId: entry.workerId,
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
      dateSection(),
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
    tasks: [replyTask, ...(deps.workerCleanupTask ? [deps.workerCleanupTask] : [])],
    hooks: [
      hook(GenerationTask, {
        afterRun: (run) => ({
          tasks: [hookTask(replyTask, { answer: run.answer, first: run.first })],
        }),
      }),
    ],
  });
}
