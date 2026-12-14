import { contentText, StringEnum } from "@earendil-works/pi-ai";
import {
  CompactionEntry,
  type Cursor,
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  type EntryRecord,
  type GenerationHooks,
  GenerationTask,
  hook,
  hookTask,
  InboxDoc,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import { computeFileLists, extractFileOps, withToolPromptMeta } from "@eevee/agent";
import { TicketContentSchema } from "@eevee/protocol";
import { TicketRunDoc, TicketsDoc } from "../docs.ts";
import type { ProjectConfig } from "../project-config.ts";
import { DEFAULT_WORKER_INSTRUCTIONS, WORKER_EXTENSION, WORKER_PREAMBLE } from "../roles.ts";
import {
  formatTicketBrief,
  workerReadTicket,
  workerSendMessage,
  workerUpdateTicket,
} from "../ticket-ops.ts";
import { finishWorkerRunInTx } from "../worker-report.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

export function createWorkerExtension(deps: {
  readonly config: () => ProjectConfig;
  readonly restoreCheckpoint: GenerationHooks["beforeRequest"];
}) {
  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "The opening message supplies your Ticket. Read it for changed or missing details, update to-dos and meaningful progress, or send the Router a question or finding while you keep working.",
      parameters: obj({
        action: StringEnum(["read", "update", "send"] as const, {
          description: "read or update your Ticket, or send a message to the Router",
        }),
        message: opt(str({ minLength: 1, description: "Message to the Router (send only)." })),
        progress: opt(
          str({
            description: "Short progress note for the board: milestone, next step, or blocker.",
          }),
        ),
        check: opt(arr(str({ minLength: 1 }), { description: "To-do ids to tick, such as t1" })),
        uncheck: opt(arr(str({ minLength: 1 }), { description: "To-do ids to untick" })),
        outcome: opt(
          StringEnum(["done", "blocked"] as const, {
            description:
              "Set done to report even with services still running, or blocked when you need input to continue.",
          }),
        ),
      }),
      structuredOutputSchema: obj({ ticket: TicketContentSchema }),
      execute: async (args, api, context) => {
        try {
          const updating =
            args.progress !== undefined ||
            args.check !== undefined ||
            args.uncheck !== undefined ||
            args.outcome !== undefined;
          if (args.action === "send") {
            const message = args.message?.trim();
            if (!message) return toolErrorResult("message is required when action='send'.");
            if (updating) {
              return toolErrorResult("Use action='update' for progress, to-dos and outcome.");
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
            return toolErrorResult(
              "Pass progress, check, uncheck or outcome when action='update'.",
            );
          }
          const ticket = await workerUpdateTicket(
            api,
            api.conversationId,
            {
              ...(args.progress === undefined ? {} : { progress: args.progress }),
              ...(args.check === undefined ? {} : { check: args.check }),
              ...(args.uncheck === undefined ? {} : { uncheck: args.uncheck }),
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
    { promptSnippet: "Manage this Ticket or message the Router" },
  );

  const reportTask = defineTask<{ answer: EntryId; first?: EntryId }, { phase: "deliver" }, null>({
    name: "eevee.ticket-report",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        const answer = await runtime.entry(task.input.answer, context);
        const message = answer?.model?.find((entry) => entry.role === "assistant");
        const report = message?.role === "assistant" ? contentText(message.content).trim() : "";
        const entries: EntryRecord[] = [];
        let cursor: Cursor | undefined;
        do {
          const page = await runtime.entries(
            {
              ...(task.input.first === undefined ? {} : { minEntryId: task.input.first }),
              maxEntryId: task.input.answer,
              order: "ascending",
            },
            64,
            cursor,
            context,
          );
          entries.push(...page.items.filter((entry) => !CompactionEntry.is(entry)));
          cursor = page.next;
        } while (cursor !== undefined);
        const editedPaths = computeFileLists(extractFileOps(entries)).modifiedFiles;
        await runtime.commit(async (tx) => {
          const completed = {
            status: "terminal",
            outcome: { status: "completed", result: null },
          } as const;
          const { tickets } = await tx.doc(TicketsDoc);
          const ticket = tickets.find(
            (item) => item.run?.conversationId === runtime.conversationId,
          );
          if (!ticket?.run || ticket.status !== "running") return completed;
          const state = await tx.doc(TicketRunDoc, ticket.id, null);
          if (editedPaths.length) {
            state.editedPaths = [...new Set([...(state.editedPaths ?? []), ...editedPaths])].sort();
          }
          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          if (
            state.pendingPrompt !== undefined ||
            inbox.items.some((item) => item.mode !== "write")
          ) {
            return completed;
          }
          await finishWorkerRunInTx(tx, ticket, state, {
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
    tools: [ticketTool],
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
