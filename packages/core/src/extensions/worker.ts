import { contentText } from "@earendil-works/pi-ai";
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
import { obj, str } from "@earendil-works/pi-schema";
import {
  computeFileLists,
  countActiveTasksInTx,
  extractFileOps,
  withToolPromptMeta,
} from "@eevee/agent";
import { TicketResponseSchema } from "@eevee/protocol";
import { WorkerDoc, WorkerReportsDoc } from "../docs.ts";
import { ProjectError } from "../errors.ts";
import type { ProjectConfig } from "../project-config.ts";
import { DEFAULT_WORKER_INSTRUCTIONS, WORKER_EXTENSION, WORKER_PREAMBLE } from "../roles.ts";
import { requireTicketAssignmentInTx, updateWorkerTicketProgress } from "../ticket-ops.ts";
import { workerIdFor } from "../worker-ops.ts";
import { formatEditedPaths } from "../worker-report.ts";
import { projectToolError, toolResult } from "./tool-result.ts";

const MAX_REPORT_CHARS = 4000;

export function createWorkerExtension(deps: { readonly config: () => ProjectConfig }) {
  const progressTool = withToolPromptMeta(
    defineTool({
      name: "ticket_progress",
      description: "Update the brief progress note on your linked Ticket on the project board.",
      parameters: obj({
        progress: str({
          minLength: 1,
          description:
            "Short note for the project board: current milestone, next step, or blocker.",
        }),
      }),
      structuredOutputSchema: TicketResponseSchema,
      execute: async (args, api, context) => {
        try {
          const workerId = workerIdFor(api.conversationId);
          const ticket = await updateWorkerTicketProgress(api, workerId, args.progress, context);
          return toolResult(
            `Updated progress on ${ticket.id} [${ticket.status}] for ${workerId}.`,
            { ticket },
          );
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Update progress on your linked Ticket" },
  );

  const reportTask = defineTask<{ answer: EntryId; first?: EntryId }, { phase: "deliver" }, null>({
    name: "eevee.worker-report",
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
        const edited = formatEditedPaths(computeFileLists(extractFileOps(entries)).modifiedFiles);
        const workerId = workerIdFor(runtime.conversationId);
        await runtime.commit(async (tx) => {
          const { worker } = await tx.doc(WorkerDoc, workerId, null);
          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          if (
            worker?.status === "running" &&
            !inbox.items.some((item) => item.mode === "steer") &&
            (await countActiveTasksInTx(tx, runtime.conversationId)) === 0
          ) {
            worker.status = "finished";
            worker.updatedAt = Date.now();
            worker.report = report;
            worker.reportRef = {
              conversationId: worker.conversationId,
              entryId: task.input.answer,
            };
            if (worker.ticketId !== undefined) {
              try {
                await requireTicketAssignmentInTx(tx, worker);
              } catch (error) {
                if (!(error instanceof ProjectError) || error.code !== "stale_assignment")
                  throw error;
                return {
                  status: "terminal",
                  outcome: {
                    status: "failed",
                    error: { message: error.message, detail: { code: error.code } },
                  },
                } as const;
              }
            }
            const reports = await tx.doc(WorkerReportsDoc);
            const text = report.slice(0, MAX_REPORT_CHARS) || "(empty final reply)";
            const suffix =
              report.length > MAX_REPORT_CHARS ? "\n\n[Truncated; see the Worker transcript.]" : "";
            reports.pending.push({
              workerId,
              ...(worker.ticketId === undefined ? {} : { ticketId: worker.ticketId }),
              conversationId: worker.conversationId,
              answerEntryId: task.input.answer,
              content: text + suffix + (edited === "" ? "" : `\n\n${edited}`),
              finishedAt: worker.updatedAt,
            });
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
    tools: [progressTool],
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
