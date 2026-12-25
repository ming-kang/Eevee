import {
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  section,
  wrapSection,
} from "@earendil-works/pi-durable";
import { lit, obj, str } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import { WorkerId } from "@eevee/protocol";
import { dateSection } from "../date-anchor.ts";
import { NoticeEntry } from "../docs.ts";
import { ProjectError } from "../errors.ts";
import { workerHistoryTool } from "../history/worker.ts";
import type { ProjectConfig } from "../project-config.ts";
import {
  composeRoleInstructions,
  DEFAULT_WORKER_INSTRUCTIONS,
  WORKER_EXTENSION,
  WORKER_PREAMBLE,
} from "../roles.ts";
import { WorkerReply } from "../ticket-ops.ts";
import { touchTicket, workerInTx } from "../ticket-store.ts";
import { pendingQuestionOf } from "../views.ts";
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
            const live = await tx.doc(LiveDoc, api.conversationId);
            const pending = pendingQuestionOf(live);
            if (pending && pending.taskId !== api.taskId)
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
            touchTicket(ticket);
          }, context);
          await api.details({ question: trimmed }, context);
          return { kind: "sleep" as const, signals: [WorkerReply.key("answer")] };
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Ask the Router a question and pause until it replies" },
  );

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
    hooks: [
      hook(GenerationTask, {
        afterRun: () => ({ tasks: [] }),
      }),
    ],
  });
}
