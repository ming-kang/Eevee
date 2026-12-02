import { contentText } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  type EntryRecord,
  GenerationTask,
  hook,
  hookTask,
  InboxDoc,
  ROOT_CONVERSATION_ID,
  section,
  type ToolExecutionResult,
  wrapSection,
} from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt } from "@earendil-works/pi-schema";
import { isTaskActiveStatus, TaskRecordDoc, TasksBoardDoc, withToolPromptMeta } from "@eevee/agent";
import { TicketRecordSchema, TicketTodoOpSchema, type TicketToolDetails } from "@eevee/protocol";
import {
  cloneTicketDoc,
  findTicketByConversation,
  findTicketByConversationInTx,
  TicketDoc,
  type TicketDocState,
} from "../docs.ts";
import { ProjectError } from "../errors.ts";
import { formatTicketMarkdown, formatTodoCheckbox } from "../format.ts";
import { admitNotice } from "../notice.ts";
import { DEFAULT_WORKER_INSTRUCTIONS, WORKER_EXTENSION, WORKER_PREAMBLE } from "../roles.ts";
import { applyTodoOps } from "../todo-ops.ts";
import { toolErrorResult } from "./tool-result.ts";

export const HANDOFF_TASK_NAME = "eevee.worker-handoff";
export const HANDOFF_MAX_CHARS = 4000;

export type WorkerHandoffInput = {
  readonly reason: "answer" | "terminate";
  readonly first: EntryId;
  readonly answer: EntryId;
  readonly last: EntryId;
};

type HandoffCheckpoint = {
  phase: "deliver";
};

function answerTextOf(entry: EntryRecord | undefined): string {
  const message = entry?.model?.[0];
  if (message?.role !== "assistant") return "";
  return contentText(message.content).trim();
}

export function createWorkerHandoffTask() {
  return defineTask<WorkerHandoffInput, HandoffCheckpoint, null>({
    name: HANDOFF_TASK_NAME,
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        const answerEntry = await runtime.entry(task.input.answer, context);
        const root = await runtime.conversation(ROOT_CONVERSATION_ID, context);
        const fullAnswer = answerTextOf(answerEntry);
        const truncated = fullAnswer.length > HANDOFF_MAX_CHARS;
        const answer = truncated ? fullAnswer.slice(0, HANDOFF_MAX_CHARS) : fullAnswer;

        await runtime.commit(async (tx) => {
          const terminal = {
            status: "terminal",
            outcome: { status: "completed", result: null },
          } as const;
          if (root === undefined) return terminal;

          const tasksBoard = await tx.doc(TasksBoardDoc, runtime.conversationId);
          for (const taskId of tasksBoard.order) {
            const record = await tx.doc(TaskRecordDoc, runtime.conversationId, taskId, null);
            if (isTaskActiveStatus(record.status)) return terminal;
          }

          const inbox = await tx.doc(InboxDoc, runtime.conversationId);
          if (inbox.items.some((item) => item.mode === "steer" || item.mode === "followUp")) {
            return terminal;
          }

          const ticket = await findTicketByConversationInTx(tx, runtime.conversationId);
          if (
            ticket === undefined ||
            ticket.status !== "open" ||
            ticket.execution === undefined ||
            ticket.execution.closedAt !== undefined
          ) {
            return terminal;
          }

          const truncationHint = truncated
            ? `\n\n[Answer truncated to ${HANDOFF_MAX_CHARS} characters. Use ticket({ action: "logs", ticketId: "${ticket.id}" }) to read the full reply.]`
            : "";
          const text = answer.length === 0 ? "(empty final reply)" : answer;
          await admitNotice(tx, root, {
            content: `Ticket ${ticket.id} ("${ticket.title}") finished:\n\n${text}${truncationHint}`,
            data: {
              type: "handoff",
              ticketId: ticket.id,
              ticketTitle: ticket.title,
              epoch: ticket.execution.epoch,
              conversationId: runtime.conversationId,
              answerEntryId: task.input.answer,
            },
            requestId: `eevee.handoff:${task.input.answer}`,
            whenBusy: "followUp",
            onAbort: "keep",
          });
          return terminal;
        }, context);
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(
        async () =>
          ({
            status: "terminal",
            outcome: { status: "aborted" },
          }) as const,
        context,
      );
    },
  });
}

export type WorkerExtensionDeps = {
  readonly projectMemory?: () => string | undefined;
  readonly workerInstructions?: string;
};

export function createWorkerExtension(deps: WorkerExtensionDeps = {}) {
  const handoffTask = createWorkerHandoffTask();
  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description:
        "Read your assigned Ticket specification or apply item-level TODO updates (add, update, remove, move).",
      parameters: obj({
        action: oneOf(["read", "todos"], {
          description:
            "read returns the full Ticket specification with TODO IDs; todos applies item-level TODO operations",
        }),
        ops: opt(
          arr(TicketTodoOpSchema, {
            minItems: 1,
            description:
              "Item-level TODO operations (add, update, remove, move) when action='todos'",
          }),
        ),
      }),
      structuredOutputSchema: obj(
        {
          action: oneOf(["read", "todos"]),
          ticket: TicketRecordSchema,
        },
        { open: true },
      ),
      execute: async (args, api, context): Promise<ToolExecutionResult<TicketToolDetails>> => {
        if (args.action === "read") {
          const ticket = await findTicketByConversation(api, api.conversationId, context);
          if (ticket === undefined) {
            return toolErrorResult("This conversation is not bound to a Ticket.");
          }
          const details: TicketToolDetails = { kind: "ticket", action: "read", ticket };
          return {
            output: [{ type: "text", text: formatTicketMarkdown(ticket) }],
            structuredOutput: {
              action: "read",
              ticket,
            },
            details,
          };
        }

        if (args.ops === undefined || args.ops.length === 0) {
          return toolErrorResult("ops array is required when action='todos'.");
        }
        const ops = args.ops;

        type TodosOutcome = { readonly error: string } | { readonly ticket: TicketDocState };

        const outcome = await api.commit(async (tx): Promise<TodosOutcome> => {
          const found = await findTicketByConversationInTx(tx, api.conversationId);
          if (found === undefined) {
            return { error: "This conversation is not bound to a Ticket." };
          }
          if (found.status !== "open" || found.execution?.closedAt !== undefined) {
            return { error: `Ticket ${found.id} is closed.` };
          }
          const ticket = await tx.doc(TicketDoc, found.id, null);
          try {
            ticket.todos = applyTodoOps(ticket.todos, ops);
          } catch (error) {
            if (error instanceof ProjectError) return { error: error.message };
            throw error;
          }
          ticket.revision += 1;
          ticket.updatedAt = api.now();
          return { ticket: cloneTicketDoc(ticket) };
        }, context);

        if ("error" in outcome) return toolErrorResult(outcome.error);
        const completed = outcome.ticket.todos.filter((t) => t.status === "completed").length;
        const header = `Updated TODOs on ${outcome.ticket.id} (${completed}/${outcome.ticket.todos.length} completed, rev ${outcome.ticket.revision}).`;
        const todoLines = outcome.ticket.todos.map(
          (todo) =>
            `- ${formatTodoCheckbox(todo.status)} \`${todo.id}\` ${todo.content} (${todo.status})`,
        );
        const text = todoLines.length === 0 ? header : `${header}\n${todoLines.join("\n")}`;
        const details: TicketToolDetails = {
          kind: "ticket",
          action: "todos",
          ticket: outcome.ticket,
        };
        return {
          output: [{ type: "text", text }],
          structuredOutput: {
            action: "todos",
            ticket: outcome.ticket,
          },
          details,
        };
      },
    }),
    {
      promptSnippet:
        "Read your assigned Ticket specification or apply item-level TODO updates by todoId",
      promptGuidelines: [
        "Call ticket(read) after context compaction or a ticket_updated notice to reload the full Ticket specification, and update individual TODO items via ticket(todos) with item-level ops (add, update, remove, move).",
      ],
    },
  );

  const workerRoleSection = section("worker-role", () => {
    const text = (deps.workerInstructions ?? DEFAULT_WORKER_INSTRUCTIONS).trim();
    return text ? text : undefined;
  });

  const projectMemorySection = section("project-memory", () => {
    const text = deps.projectMemory?.()?.trim();
    return text ? text : undefined;
  });

  return defineExtension({
    name: WORKER_EXTENSION,
    tools: [ticketTool],
    sections: [workerRoleSection, projectMemorySection],
    wraps: [
      wrapSection("preamble", (base) => ({
        ...base,
        render: () => WORKER_PREAMBLE,
      })),
    ],
    tasks: [handoffTask],
    hooks: [
      hook(GenerationTask, {
        afterRun: (run) => ({ tasks: [hookTask(handoffTask, run)] }),
      }),
    ],
  });
}
