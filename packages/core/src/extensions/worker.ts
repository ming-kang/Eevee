import { contentText, StringEnum } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  type GenerationHooks,
  GenerationTask,
  hook,
  hookTask,
  InboxDoc,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import { obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { TicketContentSchema } from "@eevee/protocol";
import { TicketsDoc, WorkerRunDoc } from "../docs.ts";
import type { ProjectConfig } from "../project-config.ts";
import { DEFAULT_WORKER_INSTRUCTIONS, WORKER_EXTENSION, WORKER_PREAMBLE } from "../roles.ts";
import {
  formatTicketBrief,
  workerReadTicket,
  workerSendMessage,
  workerUpdateTicket,
} from "../ticket-ops.ts";
import { findWorker } from "../ticket-workers.ts";
import { readWorkerEdits } from "../worker-edits.ts";
import { finishWorkerRunInTx } from "../worker-report.ts";
import { readTicketSection, sectionResults, ticketSectionFields } from "./ticket-sections.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";
import { workerHistoryTool } from "./worker-history.ts";

export function createWorkerExtension(deps: {
  readonly config: () => ProjectConfig;
  readonly restoreCheckpoint: GenerationHooks["beforeRequest"];
}) {
  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Read your Ticket or a report, update your own progress or outcome, or send the Router a question or finding. Only the Router maintains the checklist.",
      parameters: obj({
        action: StringEnum(["read", "update", "send"] as const, {
          description: "read or update your Ticket, or send a message to the Router",
        }),
        ...ticketSectionFields,
        message: opt(str({ minLength: 1, description: "Message to the Router (send only)." })),
        progress: opt(
          str({
            description: "Your own progress only: milestone, next step, or blocker for the Router.",
          }),
        ),
        outcome: opt(
          StringEnum(["done", "blocked"] as const, {
            description:
              "Set done to report even with services still running, or blocked when you need input to continue.",
          }),
        ),
      }),
      structuredOutputSchema: union([obj({ ticket: TicketContentSchema }), ...sectionResults]),
      execute: async (args, api, context) => {
        try {
          const updating = args.progress !== undefined || args.outcome !== undefined;
          if (
            args.section !== undefined ||
            args.before !== undefined ||
            args.reportId !== undefined
          ) {
            if (args.action === "read") return await readTicketSection(args, api, context);
            if (
              args.action !== "update" ||
              args.section !== "progress" ||
              args.before !== undefined ||
              args.reportId !== undefined
            )
              return toolErrorResult("Workers can only update their own progress and outcome.");
          }
          if (args.action === "send") {
            const message = args.message?.trim();
            if (!message) return toolErrorResult("message is required when action='send'.");
            if (updating) {
              return toolErrorResult("Use action='update' for progress and outcome.");
            }
            const ticket = await workerSendMessage(api, message, context);
            return toolResult("Sent to Router.", { ticket });
          }
          if (args.message !== undefined) {
            return toolErrorResult("message is only valid for action='send'.");
          }
          if (args.action === "read") {
            const ticket = await workerReadTicket(api, api.conversationId, context);
            return toolResult(formatTicketBrief(ticket), { ticket });
          }
          if (!updating) {
            return toolErrorResult("Pass progress or outcome when action='update'.");
          }
          const ticket = await workerUpdateTicket(
            api,
            api.conversationId,
            {
              ...(args.progress === undefined ? {} : { progress: args.progress }),
              ...(args.outcome === undefined ? {} : { outcome: args.outcome }),
            },
            context,
          );
          const open = ticket.todos.filter((todo) => !todo.done).map((todo) => todo.id);
          return toolResult(
            `Updated. Open to-dos: ${open.join(", ") || "none"}.` +
              (args.outcome === undefined ? "" : ` Outcome: ${args.outcome}.`),
            { ticket },
          );
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Read this Ticket and reports, update your progress or message the Router" },
  );

  const reportTask = defineTask<{ answer: EntryId; first: EntryId }, { phase: "deliver" }, null>({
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
        await runtime.commit(async (tx) => {
          const completed = {
            status: "terminal",
            outcome: { status: "completed", result: null },
          } as const;
          const { tickets } = await tx.doc(TicketsDoc);
          const owner = findWorker(tickets, runtime.conversationId);
          if (owner?.worker.status !== "running") return completed;
          const { ticket, worker } = owner;
          const state = await tx.doc(WorkerRunDoc, runtime.conversationId);
          if (state.minEntryId !== undefined && task.input.answer < state.minEntryId)
            return completed;
          if (editedPaths.length) {
            state.editedPaths = [...new Set([...(state.editedPaths ?? []), ...editedPaths])].sort();
          }
          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          if (
            state.pendingSpecChange ||
            state.pendingPrompt !== undefined ||
            inbox.items.some((item) => item.mode !== "write")
          ) {
            return completed;
          }
          await finishWorkerRunInTx(tx, ticket, worker, state, {
            outcome: "reply",
            text: report,
            entryId: task.input.answer,
            truncated: message?.stopReason === "length",
          });
          return completed;
        }, context);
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
    tools: [ticketTool, workerHistoryTool],
    sections: [
      section("project", () => {
        const { title, workspaces } = deps.config();
        return [`Project: ${title}`, "Workspaces:", ...workspaces.map((dir) => `- ${dir}`)].join(
          "\n",
        );
      }),
      section(
        "worker-role",
        () => (deps.config().workerInstructions ?? DEFAULT_WORKER_INSTRUCTIONS).trim() || undefined,
      ),
      section("project-memory", () => deps.config().memory?.trim() || undefined),
    ],
    wraps: [wrapSection("preamble", (base) => ({ ...base, render: () => WORKER_PREAMBLE }))],
    tasks: [reportTask],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: deps.restoreCheckpoint,
        afterRun: (run) => ({
          tasks: [hookTask(reportTask, { answer: run.answer, first: run.first })],
        }),
      }),
    ],
  });
}
