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
import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { isTaskActiveStatus, TaskRecordDoc, TasksBoardDoc, withToolPromptMeta } from "@eevee/agent";
import {
  findWorkerByConversation,
  findWorkerByConversationInTx,
  NOTICE_ENTRY_KIND,
  ProjectBoardDoc,
  readTicket,
  TicketDoc,
  type TicketDocState,
} from "../docs.ts";
import { DEFAULT_WORKER_INSTRUCTIONS, WORKER_EXTENSION, WORKER_PREAMBLE } from "../roles.ts";
import { formatTicketMarkdown, formatTodoCheckbox } from "../views.ts";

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

function errorResult(message: string): ToolExecutionResult {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
  };
}

function cloneTicketState(ticket: TicketDocState): TicketDocState {
  return {
    id: ticket.id,
    title: ticket.title,
    body: ticket.body,
    todos: ticket.todos.map((item) => ({ content: item.content, status: item.status })),
    status: ticket.status,
    ...(ticket.workerId === undefined ? {} : { workerId: ticket.workerId }),
    ...(ticket.note === undefined ? {} : { note: ticket.note }),
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    ...(ticket.closedAt === undefined ? {} : { closedAt: ticket.closedAt }),
  };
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

          const worker = await findWorkerByConversationInTx(tx, runtime.conversationId);
          if (worker === undefined || worker.closedAt !== undefined) return terminal;

          const ticketId = worker.ticketId;
          const truncationHint = truncated
            ? `\n\n[Answer truncated to ${HANDOFF_MAX_CHARS} characters. Use worker({ action: "inspect", target: "${worker.id}", include: "transcript" }) to read the full reply.]`
            : "";
          const text = answer.length === 0 ? "(empty final reply)" : answer;
          await root.admit(tx, {
            type: "input",
            content: `Worker ${worker.name} (${worker.id}) finished:\n\n${text}${truncationHint}`,
            whenBusy: "followUp",
            onAbort: "keep",
            requestId: `eevee.handoff:${task.input.answer}`,
            entry: {
              kind: NOTICE_ENTRY_KIND,
              data: {
                type: "handoff",
                workerId: worker.id,
                workerName: worker.name,
                ticketId,
                answerEntryId: task.input.answer,
              },
            },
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
        "Read your assigned Ticket specification or update its structured TODO checklist.",
      parameters: obj({
        action: oneOf(["read", "todos"], {
          description:
            "read returns the full Ticket specification; todos replaces the Ticket's TODO checklist",
        }),
        todos: opt(
          arr(
            obj({
              content: str({ minLength: 1, description: "Step description" }),
              status: oneOf(["pending", "in_progress", "completed"], {
                description: "Current step status",
              }),
            }),
            { description: "Complete updated TODO list when action='todos'" },
          ),
        ),
      }),
      structuredOutputSchema: obj(
        {
          action: oneOf(["read", "todos"]),
          ticket: obj(
            {
              id: str(),
              title: str(),
              body: str(),
              status: oneOf(["draft", "open", "done", "cancelled"]),
              todos: arr(
                obj({
                  content: str(),
                  status: oneOf(["pending", "in_progress", "completed"]),
                }),
              ),
              workerId: opt(str()),
              note: opt(str()),
              createdAt: num(),
              updatedAt: num(),
              closedAt: opt(num()),
            },
            { open: true },
          ),
        },
        { open: true },
      ),
      execute: async (args, api, context): Promise<ToolExecutionResult> => {
        if (args.action === "read") {
          const worker = await findWorkerByConversation(api, api.conversationId, context);
          if (worker === undefined) {
            return errorResult("This conversation is not registered as a Worker.");
          }
          const ticket = await readTicket(api, worker.ticketId, context);
          if (ticket === undefined) {
            return errorResult(`Assigned ticket ${worker.ticketId} was not found.`);
          }
          return {
            output: [{ type: "text", text: formatTicketMarkdown(ticket) }],
            structuredOutput: {
              action: "read",
              ticket,
            },
          };
        }

        if (args.todos === undefined) {
          return errorResult("todos array is required when action='todos'.");
        }
        const nextTodos = args.todos.map((item) => ({
          content: item.content,
          status: item.status,
        }));

        type TodosOutcome = { readonly error: string } | { readonly ticket: TicketDocState };

        const outcome = await api.commit(async (tx): Promise<TodosOutcome> => {
          const worker = await findWorkerByConversationInTx(tx, api.conversationId);
          if (worker === undefined) {
            return { error: "This conversation is not registered as a Worker." };
          }
          if (worker.closedAt !== undefined) {
            return { error: `Worker ${worker.id} is closed.` };
          }
          const board = await tx.doc(ProjectBoardDoc);
          if (!board.ticketOrder.includes(worker.ticketId)) {
            return { error: `Assigned ticket ${worker.ticketId} was not found.` };
          }
          const ticket = await tx.doc(TicketDoc, worker.ticketId, null);
          ticket.todos = nextTodos;
          ticket.updatedAt = api.now();
          return { ticket: cloneTicketState(ticket) };
        }, context);

        if ("error" in outcome) return errorResult(outcome.error);
        const completed = outcome.ticket.todos.filter((t) => t.status === "completed").length;
        const header = `Updated TODOs on ${outcome.ticket.id} (${completed}/${outcome.ticket.todos.length} completed).`;
        const todoLines = outcome.ticket.todos.map(
          (todo) => `- ${formatTodoCheckbox(todo.status)} ${todo.content} (${todo.status})`,
        );
        const text = todoLines.length === 0 ? header : `${header}\n${todoLines.join("\n")}`;
        return {
          output: [{ type: "text", text }],
          structuredOutput: {
            action: "todos",
            ticket: outcome.ticket,
          },
        };
      },
    }),
    {
      promptSnippet: "Read your assigned Ticket or update its TODO checklist",
      promptGuidelines: [
        'Use ticket({ action: "read" }) after context compaction or a ticket_updated notice to re-read the full Ticket specification.',
        'Use ticket({ action: "todos", todos: [...] }) to break down multi-step work and keep progress up to date.',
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
