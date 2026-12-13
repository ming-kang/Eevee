import { contentText, StringEnum } from "@earendil-works/pi-ai";
import {
  type Cursor,
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  type EntryRecord,
  GenerationTask,
  hook,
  hookTask,
  InboxDoc,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import {
  computeFileLists,
  countActiveTasksInTx,
  extractFileOps,
  withToolPromptMeta,
} from "@eevee/agent";
import { clipText, REPORT_PREVIEW_CHARS, TicketContentSchema } from "@eevee/protocol";
import { TicketRunDoc, TicketsDoc } from "../docs.ts";
import { appendEvents, ticketEvent } from "../events.ts";
import type { ProjectConfig } from "../project-config.ts";
import { bumpRevision } from "../revision.ts";
import { DEFAULT_WORKER_INSTRUCTIONS, WORKER_EXTENSION, WORKER_PREAMBLE } from "../roles.ts";
import {
  formatTicketBrief,
  workerReadTicket,
  workerSendMessage,
  workerUpdateTicket,
} from "../ticket-ops.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";

export function createWorkerExtension(deps: { readonly config: () => ProjectConfig }) {
  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Read your Ticket, update progress, to-dos or outcome, or send the Router a question or finding while you keep working.",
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
              "Outcome of this run: done when the work is complete, blocked when you cannot continue",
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
    { promptSnippet: "Read or update your Ticket, or message the Router" },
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
          entries.push(...page.items);
          cursor = page.next;
        } while (cursor !== undefined);
        const editedPaths = computeFileLists(extractFileOps(entries)).modifiedFiles;
        await runtime.commit(async (tx) => {
          const { tickets } = await tx.doc(TicketsDoc);
          const ticket = tickets.find(
            (item) => item.run?.conversationId === runtime.conversationId,
          );
          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          if (
            ticket?.run !== undefined &&
            ticket.status === "running" &&
            !inbox.items.some((item) => item.mode === "steer") &&
            (await countActiveTasksInTx(tx, runtime.conversationId)) === 0
          ) {
            const state = await tx.doc(TicketRunDoc, ticket.id, null);
            if (state.pendingPrompt === undefined) {
              const now = Date.now();
              const status = state.outcome === "blocked" ? "blocked" : "review";
              delete state.outcome;
              ticket.status = status;
              ticket.run.updatedAt = now;
              ticket.report = {
                text: report,
                editedPaths: [...editedPaths],
                entryRef: { conversationId: ticket.run.conversationId, entryId: task.input.answer },
                at: now,
              };
              bumpRevision(ticket, now);
              const durationMs = Math.max(0, now - (state.runStartedAt ?? now));
              delete state.runStartedAt;
              await appendEvents(tx, [
                ticketEvent(
                  ticket,
                  { type: "ticket.status", data: { from: "running", to: status } },
                  { revised: true },
                ),
                ticketEvent(
                  ticket,
                  {
                    type: "run.ended",
                    data: {
                      outcome: status,
                      ...(report === "" ? {} : { preview: clipText(report, REPORT_PREVIEW_CHARS) }),
                      reportRef: {
                        conversationId: ticket.run.conversationId,
                        entryId: task.input.answer,
                      },
                      editedCount: editedPaths.length,
                      durationMs,
                    },
                  },
                  { revised: true },
                ),
              ]);
            }
          }
          return { status: "terminal", outcome: { status: "completed", result: null } } as const;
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
        afterRun: (run) => ({
          tasks: [hookTask(reportTask, { answer: run.answer, first: run.first })],
        }),
      }),
    ],
  });
}
