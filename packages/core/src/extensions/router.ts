import type { Context } from "@earendil-works/chord/context";
import { StringEnum } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, section, wrapSection } from "@earendil-works/pi-durable";
import { obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { withToolPromptMeta } from "@eevee/agent";
import {
  DispatchWorkerProperties,
  type DispatchWorkerRequest,
  ListNotesResponseSchema,
  ListTicketsResponseSchema,
  ListWorkersResponseSchema,
  NoteResponseSchema,
  type Ticket,
  TicketResponseSchema,
  type Worker,
  WorkerResponseSchema,
} from "@eevee/protocol";
import { createNote, listNotes, readNote, updateNote } from "../note-ops.ts";
import { formatModelProfiles, type ProjectConfig } from "../project-config.ts";
import { DEFAULT_ROUTER_INSTRUCTIONS, ROUTER_EXTENSION, ROUTER_PREAMBLE } from "../roles.ts";
import { createTicket, listTickets, readTicket, updateTicket } from "../ticket-ops.ts";
import { listWorkers, readWorker } from "../worker-ops.ts";
import { createAskUserTool } from "./ask-user.ts";
import { projectToolError, singleLine, toolErrorResult, toolResult } from "./tool-result.ts";

const ticketLabel = (ticket: Ticket) =>
  `${ticket.id} | [${ticket.status}] ${singleLine(ticket.title)}`;

const workerLabel = (worker: Worker) =>
  `${worker.id} | [${worker.status}] ${singleLine(worker.description ?? "")} | ticket=${worker.ticketId ?? "none"} | profile=${worker.profile ?? "default"}`;

function workerDetails(worker: Worker): string {
  return [
    ...(worker.failure === undefined
      ? []
      : [`Failure: ${worker.failure.reason}`, worker.failure.detail ?? ""]),
    ...(worker.report ? [`Report: ${worker.report}`] : []),
  ]
    .filter(Boolean)
    .join("\n");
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
            case "list": {
              const notes = await listNotes(api, context);
              return toolResult(
                notes
                  .map(
                    (note) =>
                      `- ${note.id} | ${singleLine(note.title)} | updated ${new Date(note.updatedAt).toISOString()}`,
                  )
                  .join("\n") || "No notes.",
                { notes },
              );
            }
            case "read": {
              if (args.reference === undefined) {
                return toolErrorResult("reference is required when action='read'.");
              }
              const note = await readNote(api, args.reference, context);
              return toolResult(`# ${singleLine(note.title)}\n\n${note.content}`, { note });
            }
            case "create": {
              if (args.title === undefined) {
                return toolErrorResult("title is required when action='create'.");
              }
              const note = await createNote(
                api,
                {
                  title: args.title,
                  ...(args.content === undefined ? {} : { content: args.content }),
                },
                context,
              );
              return toolResult(`Created ${note.id} | ${singleLine(note.title)}`, { note });
            }
            case "update": {
              if (args.reference === undefined) {
                return toolErrorResult("reference is required when action='update'.");
              }
              const note = await updateNote(
                api,
                args.reference,
                {
                  ...(args.title === undefined ? {} : { title: args.title }),
                  ...(args.content === undefined ? {} : { content: args.content }),
                },
                context,
              );
              return toolResult(`Updated ${note.id} | ${singleLine(note.title)}`, { note });
            }
          }
        } catch (error) {
          return projectToolError(error, api, context);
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
        minLength: 1,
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
            case "list": {
              const tickets = await listTickets(api, context);
              return toolResult(
                tickets
                  .map((ticket) => `- ${ticketLabel(ticket)} | worker=${ticket.workerId ?? "none"}`)
                  .join("\n") || "No tickets.",
                { tickets },
              );
            }
            case "read": {
              if (args.ticketId === undefined) {
                return toolErrorResult("ticketId is required when action='read'.");
              }
              const ticket = await readTicket(api, args.ticketId, context);
              return toolResult(
                `${ticketLabel(ticket)} | worker=${ticket.workerId ?? "none"} | profile=${ticket.profile ?? "default"}` +
                  (ticket.body ? `\n\n${ticket.body}` : "") +
                  (ticket.progress ? `\n\nProgress: ${ticket.progress}` : ""),
                { ticket },
              );
            }
            case "create": {
              if (args.title === undefined) {
                return toolErrorResult("title is required when action='create'.");
              }
              const profile = args.profile?.trim() || undefined;
              const ticket = await createTicket(
                api,
                {
                  title: args.title,
                  ...(args.body === undefined ? {} : { body: args.body }),
                  ...(profile === undefined ? {} : { profile }),
                },
                context,
              );
              return toolResult(`Created ${ticketLabel(ticket)}`, { ticket });
            }
            case "update": {
              if (args.ticketId === undefined) {
                return toolErrorResult("ticketId is required when action='update'.");
              }
              const ticket = await updateTicket(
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
              );
              return toolResult(`Updated ${ticketLabel(ticket)}`, { ticket });
            }
          }
        } catch (error) {
          return projectToolError(error, api, context);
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
      parameters: obj({
        ...DispatchWorkerProperties,
        ticketId: opt(
          str({ minLength: 1, description: "Existing Ticket to assign to the Worker." }),
        ),
      }),
      structuredOutputSchema: WorkerResponseSchema,
      execute: async (args, api, context) => {
        try {
          const worker = await deps.dispatch(args, context);
          return toolResult(
            `Dispatched ${worker.id} [${worker.status}] | ticket=${worker.ticketId ?? "none"}`,
            { worker },
          );
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Dispatch a background Worker for a task or Ticket" },
  );

  const messageWorkerTool = withToolPromptMeta(
    defineTool({
      name: "message_worker",
      description: "Steer an active Worker or resume a finished, failed, or stopped Worker.",
      parameters: obj({
        workerId: str({ minLength: 1, description: "ID of the Worker to steer or resume." }),
        content: str({ minLength: 1, description: "New instructions or context for the Worker." }),
      }),
      structuredOutputSchema: WorkerResponseSchema,
      execute: async (args, api, context) => {
        try {
          const worker = await deps.message(args.workerId, args.content, context);
          return toolResult(`Messaged ${worker.id} [${worker.status}].`, { worker });
        } catch (error) {
          return projectToolError(error, api, context);
        }
      },
    }),
    { promptSnippet: "Steer or resume a Worker" },
  );

  const listWorkersTool = withToolPromptMeta(
    defineTool({
      name: "list_workers",
      description: "List background Workers for this project.",
      parameters: obj({
        workerId: opt(
          str({
            minLength: 1,
            description:
              "ID of one Worker whose full report and failure details you want to inspect.",
          }),
        ),
      }),
      replay: "safe",
      structuredOutputSchema: ListWorkersResponseSchema,
      execute: async ({ workerId }, api, context) => {
        try {
          if (workerId !== undefined) {
            const worker = await readWorker(api, workerId, context);
            return toolResult(
              [workerLabel(worker), workerDetails(worker)].filter(Boolean).join("\n\n"),
              { workers: [worker] },
            );
          }
          const workers = await listWorkers(api, context);
          const lines = workers.map((worker) => {
            const preview = singleLine(workerDetails(worker));
            return `- ${workerLabel(worker)}${preview ? ` | ${preview.length <= 120 ? preview : `${preview.slice(0, 119)}…`}` : ""}`;
          });
          return toolResult(lines.join("\n") || "No workers.", { workers });
        } catch (error) {
          return projectToolError(error, api, context);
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
        workerId: str({ minLength: 1, description: "ID of the running Worker to stop." }),
      }),
      structuredOutputSchema: WorkerResponseSchema,
      execute: async (args, api, context) => {
        try {
          const worker = await deps.stop(args.workerId, context);
          return toolResult(`Stop requested for ${worker.id} [${worker.status}].`, { worker });
        } catch (error) {
          return projectToolError(error, api, context);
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
