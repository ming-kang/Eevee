import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTool,
  section,
  type ToolExecutionResult,
  wrapSection,
} from "@earendil-works/pi-durable";
import { lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  CreateNoteProperties,
  CreateTicketProperties,
  DispatchWorkerProperties,
  type DispatchWorkerRequest,
  ListNotesResponseSchema,
  ListTicketsResponseSchema,
  ListWorkersResponseSchema,
  NoteResponseSchema,
  TicketIdSchema,
  TicketResponseSchema,
  UpdateTicketProperties,
  type Worker,
  WorkerIdSchema,
  WorkerResponseSchema,
} from "@eevee/protocol";
import { ProjectError } from "../errors.ts";
import { createNote, listNotes, readNote, updateNote } from "../note-ops.ts";
import { formatModelProfiles, type ProjectConfig } from "../project-config.ts";
import { DEFAULT_ROUTER_INSTRUCTIONS, ROUTER_EXTENSION, ROUTER_PREAMBLE } from "../roles.ts";
import { createTicket, listTickets, readTicket, updateTicket } from "../ticket-ops.ts";
import { listWorkers } from "../worker-ops.ts";
import { createAskUserTool } from "./ask-user.ts";
import { toolErrorResult } from "./tool-result.ts";

function result<T extends Record<string, JsonValue>>(data: T): ToolExecutionResult {
  return { output: [{ type: "text", text: JSON.stringify(data) }], structuredOutput: data };
}

function toolError(error: unknown): ToolExecutionResult {
  if (error instanceof ProjectError) return toolErrorResult(error.message);
  throw error;
}

export function createRouterExtension(deps: {
  readonly config: () => ProjectConfig;
  readonly dispatch: (input: DispatchWorkerRequest, context: Context) => Promise<Worker>;
  readonly message: (id: string, content: string, context: Context) => Promise<Worker>;
  readonly stop: (id: string, context: Context) => Promise<Worker>;
}) {
  const { config } = deps;
  const reference = str({ minLength: 1, description: "Note id, @note-id, or exact title" });
  const noteTool = withToolPromptMeta(
    defineTool({
      name: "note",
      description: "List, read, create or update this project's Markdown notes.",
      parameters: union([
        obj({ action: lit("list") }),
        obj({ action: lit("read"), reference }),
        obj({ action: lit("create"), ...CreateNoteProperties }),
        obj({
          action: lit("update"),
          reference,
          title: opt(str({ minLength: 1 })),
          content: opt(str()),
        }),
      ]),
      structuredOutputSchema: union([ListNotesResponseSchema, NoteResponseSchema]),
      execute: async (args, api, context) => {
        try {
          switch (args.action) {
            case "list":
              return result({ notes: await listNotes(api, context) });
            case "read":
              return result({ note: await readNote(api, args.reference, context) });
            case "create":
              return result({ note: await createNote(api, args, context) });
            case "update":
              return result({ note: await updateNote(api, args.reference, args, context) });
          }
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "List, read, create or update Markdown notes" },
  );

  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description: "Read or update lightweight Tickets on the project board.",
      parameters: union([
        obj({ action: lit("list") }),
        obj({ action: lit("read"), ticketId: TicketIdSchema }),
        obj({ action: lit("create"), ...CreateTicketProperties }),
        obj({ action: lit("update"), ticketId: TicketIdSchema, ...UpdateTicketProperties }),
      ]),
      structuredOutputSchema: union([ListTicketsResponseSchema, TicketResponseSchema]),
      execute: async (args, api, context) => {
        try {
          switch (args.action) {
            case "list":
              return result({ tickets: await listTickets(api, context) });
            case "read":
              return result({ ticket: await readTicket(api, args.ticketId, context) });
            case "create":
              return result({ ticket: await createTicket(api, args, context) });
            case "update":
              return result({ ticket: await updateTicket(api, args.ticketId, args, context) });
          }
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "List, read, create or update Tickets on the board" },
  );

  const workerTool = withToolPromptMeta(
    defineTool({
      name: "worker",
      description:
        "Dispatch a background Worker, send a follow-up/steer message to one, list Workers or stop one. When dispatching a Ticket, omit profile to honor its draft profile. Final replies arrive automatically.",
      parameters: union([
        obj({ action: lit("dispatch"), ...DispatchWorkerProperties }),
        obj({
          action: lit("message"),
          workerId: WorkerIdSchema,
          content: str({ minLength: 1 }),
        }),
        obj({ action: lit("list") }),
        obj({ action: lit("stop"), workerId: WorkerIdSchema }),
      ]),
      structuredOutputSchema: union([ListWorkersResponseSchema, WorkerResponseSchema]),
      execute: async (args, api, context) => {
        try {
          switch (args.action) {
            case "list":
              return result({ workers: await listWorkers(api, context) });
            case "dispatch":
              return result({ worker: await deps.dispatch(args, context) });
            case "message":
              return result({ worker: await deps.message(args.workerId, args.content, context) });
            case "stop":
              return result({ worker: await deps.stop(args.workerId, context) });
          }
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "Dispatch, message, list or stop background Workers" },
  );

  return defineExtension({
    name: ROUTER_EXTENSION,
    tools: [noteTool, ticketTool, workerTool, createAskUserTool()],
    sections: [
      section("project", () => {
        const { title, workspaces } = config();
        return [`Project: ${title}`, "Workspaces:", ...workspaces.map((dir) => `- ${dir}`)].join(
          "\n",
        );
      }),
      section(
        "router-role",
        () => (config().routerInstructions ?? DEFAULT_ROUTER_INSTRUCTIONS).trim() || undefined,
      ),
      section("model-profiles", () => formatModelProfiles(config().modelProfiles)),
      section("project-memory", () => config().memory?.trim() || undefined),
    ],
    wraps: [wrapSection("preamble", (base) => ({ ...base, render: () => ROUTER_PREAMBLE }))],
  });
}
