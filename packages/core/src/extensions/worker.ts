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
import { arr, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { TicketContentSchema, TodoId, WorkerId } from "@eevee/protocol";
import { WorkerRunDoc } from "../docs.ts";
import type { ProjectConfig } from "../project-config.ts";
import {
  composeRoleInstructions,
  DEFAULT_WORKER_INSTRUCTIONS,
  WORKER_EXTENSION,
  WORKER_PREAMBLE,
} from "../roles.ts";
import {
  formatTicketBrief,
  WorkerReply,
  type WorkerTicketUpdate,
  workerReadTicket,
  workerSendMessage,
  workerUpdateTicket,
} from "../ticket-ops.ts";
import { workerInTx } from "../ticket-store.ts";
import { readWorkerEdits } from "../worker-edits.ts";
import { finishWorkerRunInTx } from "../worker-report.ts";
import { workerReportTool } from "./report.ts";
import { readTicketSection, sectionResults, ticketSection } from "./ticket-sections.ts";
import { projectToolError, toolErrorResult, toolResult } from "./tool-result.ts";
import { workerHistoryTool } from "./worker-history.ts";

export function createWorkerExtension(deps: {
  readonly config: () => ProjectConfig;
  readonly restoreCheckpoint: GenerationHooks["beforeRequest"];
}) {
  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      replay: "safe",
      description:
        "Read your shared Ticket brief, post progress, or set an exceptional outcome for your final reply. Only the Router edits the checklist. Normally, finish by replying directly.",
      parameters: obj({
        action: StringEnum(["read", "progress", "outcome"] as const, {
          description: "read the Ticket, post progress, or set an exceptional outcome.",
        }),
        section: opt(ticketSection),
        text: opt(
          str({
            description: 'progress: milestone, next step, or blocker. Pass "" to clear.',
          }),
        ),
        value: opt(
          StringEnum(["blocked", "done"] as const, {
            description:
              'outcome: "blocked" if you cannot continue, or "done" to submit your report while leaving a background service running. Otherwise omit and reply normally.',
          }),
        ),
      }),
      structuredOutputSchema: union([
        obj({ ticket: TicketContentSchema }),
        obj({ open: arr(TodoId.schema) }),
        ...sectionResults,
      ]),
      execute: async ({ action, section, text, value }, api, context) => {
        try {
          if (action === "read") {
            if (text !== undefined || value !== undefined)
              return toolErrorResult("Read with an optional section only.");
            if (section !== undefined) return await readTicketSection(section, api, context);
            const ticket = await workerReadTicket(api, context);
            return toolResult(formatTicketBrief(ticket), { ticket });
          }
          if (section !== undefined) return toolErrorResult("Choose a section only when reading.");
          let change: WorkerTicketUpdate;
          if (action === "progress" && text !== undefined && value === undefined)
            change = { progress: text };
          else if (action === "outcome" && value !== undefined && text === undefined)
            change = { outcome: value };
          else return toolErrorResult("Use text for progress or value for outcome, not both.");
          const open = await workerUpdateTicket(api, change, context);
          return toolResult(
            `Updated. Open to-dos: ${open.join(", ") || "none"}.` +
              (value === undefined ? "" : ` Outcome: ${value}.`),
            { open },
          );
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Read this Ticket, post progress, or set an exceptional outcome" },
  );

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
          const owner = await workerInTx(tx, WorkerId.from(runtime.conversationId));
          if (owner?.worker.status !== "running") return completed;
          const { ticket, worker } = owner;
          const state = await tx.doc(WorkerRunDoc, runtime.conversationId);
          if (editedPaths.length) {
            state.editedPaths = [...new Set([...(state.editedPaths ?? []), ...editedPaths])].sort();
          }
          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          if (
            state.pendingSpecChange ||
            state.execution.kind === "queued" ||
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
    tools: [ticketTool, workerReportTool, workerHistoryTool, askRouterTool],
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
