import { contentText } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  GenerationTask,
  hook,
  hookTask,
  ROOT_CONVERSATION_ID,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { countActiveTasksInTx, withToolPromptMeta } from "@eevee/agent";
import { TicketResponseSchema } from "@eevee/protocol";
import { WorkerDoc } from "../docs.ts";
import { ProjectError } from "../errors.ts";
import { admitNotice } from "../notice.ts";
import type { ProjectConfig } from "../project-config.ts";
import { DEFAULT_WORKER_INSTRUCTIONS, WORKER_EXTENSION, WORKER_PREAMBLE } from "../roles.ts";
import { updateWorkerTicketProgress } from "../ticket-ops.ts";
import { workerIdFor } from "../worker-ops.ts";
import { toolErrorResult } from "./tool-result.ts";

const MAX_REPORT_CHARS = 4000;

export function createWorkerExtension(deps: { readonly config: () => ProjectConfig }) {
  const progressTool = withToolPromptMeta(
    defineTool({
      name: "ticket_progress",
      description: "Update the brief progress note on your linked Ticket on the project board.",
      parameters: obj({
        progress: str({ minLength: 1 }),
      }),
      structuredOutputSchema: TicketResponseSchema,
      execute: async (args, api, context) => {
        try {
          const workerId = workerIdFor(api.conversationId);
          const ticket = await updateWorkerTicketProgress(api, workerId, args.progress, context);
          return {
            output: [{ type: "text", text: JSON.stringify({ ticket }) }],
            structuredOutput: { ticket },
          };
        } catch (error) {
          if (error instanceof ProjectError) return toolErrorResult(error.message);
          throw error;
        }
      },
    }),
    { promptSnippet: "Update progress on your linked Ticket" },
  );

  const reportTask = defineTask<{ answer: EntryId }, { phase: "deliver" }, null>({
    name: "eevee.worker-report",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        const answer = await runtime.entry(task.input.answer, context);
        const root = await runtime.conversation(ROOT_CONVERSATION_ID, context);
        const message = answer?.model?.find((entry) => entry.role === "assistant");
        const report = message?.role === "assistant" ? contentText(message.content).trim() : "";
        const workerId = workerIdFor(runtime.conversationId);
        await runtime.commit(async (tx) => {
          const { worker } = await tx.doc(WorkerDoc, workerId, null);
          if (
            worker?.status === "running" &&
            (await countActiveTasksInTx(tx, runtime.conversationId)) === 0
          ) {
            worker.status = "finished";
            worker.updatedAt = Date.now();
            worker.report = report;
            worker.reportRef = {
              conversationId: worker.conversationId,
              entryId: task.input.answer,
            };
            if (root !== undefined) {
              const text = report.slice(0, MAX_REPORT_CHARS) || "(empty final reply)";
              const suffix =
                report.length > MAX_REPORT_CHARS
                  ? "\n\n[Truncated; see the Worker transcript.]"
                  : "";
              const label =
                worker.ticketId === undefined ? workerId : `${workerId} (${worker.ticketId})`;
              await admitNotice(tx, root, {
                content: `Worker ${label} finished:\n\n${text}${suffix}`,
                data: {
                  type: "worker_report",
                  workerId,
                  ...(worker.ticketId === undefined ? {} : { ticketId: worker.ticketId }),
                  conversationId: worker.conversationId,
                  answerEntryId: task.input.answer,
                },
                requestId: `eevee.worker.report:${task.input.answer}`,
              });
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
        afterRun: (run) => ({ tasks: [hookTask(reportTask, { answer: run.answer })] }),
      }),
    ],
  });
}
