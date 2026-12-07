import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTool,
  section,
  type ToolExecutionResult,
  wrapSection,
} from "@earendil-works/pi-durable";
import { obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  DispatchWorkerProperties,
  type DispatchWorkerRequest,
  ListNotesResponseSchema,
  ListTicketsResponseSchema,
  ListWorkersResponseSchema,
  NoteResponseSchema,
  TicketResponseSchema,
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
  const noteTool = withToolPromptMeta(
    defineTool({
      name: "note",
      description: "List, read, create or update this project's Markdown notes.",
      parameters: obj({
        action: StringEnum(["list", "read", "create", "update"] as const, {
          description: "list all notes, read one note, create a note, or update an existing note",
        }),
        reference: opt(
          str({
            minLength: 1,
            description: "Note id, @note-id, or exact title (required for read and update)",
          }),
        ),
        title: opt(
          str({
            minLength: 1,
            description: "Note title (required for create; optional new title for update)",
          }),
        ),
        content: opt(
          str({ description: "Markdown note content (optional for create and update)" }),
        ),
      }),
      structuredOutputSchema: union([ListNotesResponseSchema, NoteResponseSchema]),
      execute: async (args, api, context) => {
        try {
          switch (args.action) {
            case "list":
              return result({ notes: await listNotes(api, context) });
            case "read":
              if (args.reference === undefined) {
                return toolErrorResult("reference is required when action='read'.");
              }
              return result({ note: await readNote(api, args.reference, context) });
            case "create":
              if (args.title === undefined) {
                return toolErrorResult("title is required when action='create'.");
              }
              return result({
                note: await createNote(
                  api,
                  {
                    title: args.title,
                    ...(args.content === undefined ? {} : { content: args.content }),
                  },
                  context,
                ),
              });
            case "update":
              if (args.reference === undefined) {
                return toolErrorResult("reference is required when action='update'.");
              }
              return result({
                note: await updateNote(
                  api,
                  args.reference,
                  {
                    ...(args.title === undefined ? {} : { title: args.title }),
                    ...(args.content === undefined ? {} : { content: args.content }),
                  },
                  context,
                ),
              });
          }
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "List, read, create or update Markdown notes" },
  );

  const ticketParameters = obj({
    action: StringEnum(["list", "read", "create", "update"] as const, {
      description:
        "list all tickets, read one ticket, create a ticket, or update an existing ticket",
    }),
    ticketId: opt(
      str({
        pattern: "^tk-[a-z0-9]{8}$",
        description: "Ticket id (required for read and update)",
      }),
    ),
    title: opt(
      str({
        minLength: 1,
        description: "Ticket title (required for create; optional new title for update)",
      }),
    ),
    body: opt(str({ description: "Markdown specification (optional for create and update)" })),
    progress: opt(str({ description: "Brief progress note (update only)" })),
    profile: opt(
      str({
        description: 'Model profile name (optional for create/update; pass "" on update to clear)',
      }),
    ),
    status: opt(
      StringEnum(["open", "done"] as const, {
        description: "Ticket status: 'open' or 'done' (update only)",
      }),
    ),
  });

  const ticketTool = withToolPromptMeta(
    defineTool({
      name: "ticket",
      description: "List, read, create or update lightweight Tickets on the project board.",
      parameters: ticketParameters,
      prepareArguments: (raw): Static<typeof ticketParameters> => {
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
          const record = raw as Record<string, unknown>;
          if (record.profile === null) {
            return { ...record, profile: "" } as Static<typeof ticketParameters>;
          }
        }
        return raw as Static<typeof ticketParameters>;
      },
      structuredOutputSchema: union([ListTicketsResponseSchema, TicketResponseSchema]),
      execute: async (args, api, context) => {
        try {
          switch (args.action) {
            case "list":
              return result({ tickets: await listTickets(api, context) });
            case "read":
              if (args.ticketId === undefined) {
                return toolErrorResult("ticketId is required when action='read'.");
              }
              return result({ ticket: await readTicket(api, args.ticketId, context) });
            case "create": {
              if (args.title === undefined) {
                return toolErrorResult("title is required when action='create'.");
              }
              const profile = args.profile?.trim() || undefined;
              return result({
                ticket: await createTicket(
                  api,
                  {
                    title: args.title,
                    ...(args.body === undefined ? {} : { body: args.body }),
                    ...(profile === undefined ? {} : { profile }),
                  },
                  context,
                ),
              });
            }
            case "update":
              if (args.ticketId === undefined) {
                return toolErrorResult("ticketId is required when action='update'.");
              }
              return result({
                ticket: await updateTicket(
                  api,
                  args.ticketId,
                  {
                    ...(args.title === undefined ? {} : { title: args.title }),
                    ...(args.body === undefined ? {} : { body: args.body }),
                    ...(args.progress === undefined ? {} : { progress: args.progress }),
                    ...(args.profile === undefined ? {} : { profile: args.profile || null }),
                    ...(args.status === undefined ? {} : { status: args.status }),
                  },
                  context,
                ),
              });
          }
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "List, read, create or update Tickets on the board" },
  );

  const dispatchWorkerTool = withToolPromptMeta(
    defineTool({
      name: "dispatch_worker",
      description:
        "Dispatch a background Worker. When dispatching a Ticket, omit profile to honor its draft profile. Final replies arrive automatically.",
      parameters: obj(DispatchWorkerProperties),
      structuredOutputSchema: WorkerResponseSchema,
      execute: async (args, _api, context) => {
        try {
          return result({ worker: await deps.dispatch(args, context) });
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "Dispatch a background Worker for a task or Ticket" },
  );

  const messageWorkerTool = withToolPromptMeta(
    defineTool({
      name: "message_worker",
      description: "Steer an active or recently finished Worker.",
      parameters: obj({
        workerId: { ...WorkerIdSchema, description: "ID of the Worker to steer." },
        content: str({ minLength: 1, description: "New instructions or context for the Worker." }),
      }),
      structuredOutputSchema: WorkerResponseSchema,
      execute: async (args, _api, context) => {
        try {
          return result({ worker: await deps.message(args.workerId, args.content, context) });
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "Steer a Worker" },
  );

  const listWorkersTool = withToolPromptMeta(
    defineTool({
      name: "list_workers",
      description: "List background Workers for this project.",
      parameters: obj({}),
      structuredOutputSchema: ListWorkersResponseSchema,
      execute: async (_args, api, context) => {
        try {
          return result({ workers: await listWorkers(api, context) });
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "List background Workers for this project" },
  );

  const stopWorkerTool = withToolPromptMeta(
    defineTool({
      name: "stop_worker",
      description: "Stop a running background Worker.",
      parameters: obj({
        workerId: { ...WorkerIdSchema, description: "ID of the running Worker to stop." },
      }),
      structuredOutputSchema: WorkerResponseSchema,
      execute: async (args, _api, context) => {
        try {
          return result({ worker: await deps.stop(args.workerId, context) });
        } catch (error) {
          return toolError(error);
        }
      },
    }),
    { promptSnippet: "Stop a running background Worker" },
  );

  return defineExtension({
    name: ROUTER_EXTENSION,
    tools: [
      noteTool,
      ticketTool,
      dispatchWorkerTool,
      messageWorkerTool,
      listWorkersTool,
      stopWorkerTool,
      createAskUserTool(),
    ],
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
