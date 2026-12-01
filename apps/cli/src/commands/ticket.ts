import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  availableTicketActions,
  type EditTicketRequest,
  parseWithSchema,
  type StartTicketRequest,
  type TicketId,
  TicketStatusSchema,
  type TicketTodoOp,
  TodoIdSchema,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import type { Command } from "commander";
import {
  collectRepeatedFlag,
  parseModelFlag,
  parseNonEmpty,
  parsePositiveIntFlag,
  parseProjectIdFlag,
  parseTicketId,
  parseTodoUpdateFlag,
} from "../args.ts";
import { resolveProjectId, runEngineCommand } from "../command-helpers.ts";
import { formatTicketActionSummary, formatTicketDetail, formatTicketList } from "../format.ts";

async function readOptionalBody(
  body: string | undefined,
  bodyFile: string | undefined,
): Promise<string | undefined> {
  if (body !== undefined && bodyFile !== undefined) {
    throw new Error("Cannot combine --body and --body-file");
  }
  if (bodyFile !== undefined) {
    return readFile(resolve(bodyFile), "utf8");
  }
  return body;
}

export function registerTicketCommands(program: Command, env: NodeJS.ProcessEnv): void {
  const ticketCommand = program
    .command("ticket")
    .description("Create, inspect, edit, and control project Tickets");

  ticketCommand
    .command("new")
    .description("Create a new draft Ticket")
    .argument("<title>", "Ticket title")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--body <text>", "Markdown specification body")
    .option("--body-file <path>", "Read specification body from a file")
    .option("--todo <item>", "Add an initial TODO item (repeatable)", collectRepeatedFlag)
    .option("--json", "Output JSON")
    .action(
      async (
        rawTitle: string,
        options: {
          project?: string;
          body?: string;
          bodyFile?: string;
          todo?: string[];
          json?: boolean;
        },
      ) => {
        const title = parseNonEmpty(rawTitle, "title");
        const explicitProject = parseProjectIdFlag(options.project);
        const body = await readOptionalBody(options.body, options.bodyFile);
        const todos = options.todo?.map((item) => ({ content: parseNonEmpty(item, "--todo") }));

        await runEngineCommand(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            return client.createTicket(projectId, {
              title,
              ...(body === undefined ? {} : { body }),
              ...(todos === undefined || todos.length === 0 ? {} : { todos }),
            });
          },
          (response) => formatTicketActionSummary("Created", response.ticket),
        );
      },
    );

  ticketCommand
    .command("list")
    .description("List Tickets in a project")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--status <status>", "Filter by status: draft, open, done, or cancelled")
    .option("--json", "Output JSON")
    .action(async (options: { project?: string; status?: string; json?: boolean }) => {
      const explicitProject = parseProjectIdFlag(options.project);
      const status =
        options.status === undefined
          ? undefined
          : parseWithSchema(TicketStatusSchema, options.status, "--status");

      await runEngineCommand(
        env,
        options,
        async (client) => {
          const projectId = await resolveProjectId(client, explicitProject);
          const state = await client.getProjectState(projectId);
          const tickets =
            status === undefined
              ? state.tickets
              : state.tickets.filter((view) => view.ticket.status === status);
          return { projectId, tickets };
        },
        (result) => formatTicketList(result.tickets),
      );
    });

  ticketCommand
    .command("show")
    .description("Show detailed Ticket view, TODOs, tasks, allowed actions, and pending inbox")
    .argument("<tid>", "Ticket ID (e.g. ticket-a1b2c3)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--json", "Output JSON")
    .action(async (rawTid: string, options: { project?: string; json?: boolean }) => {
      const ticketId = parseTicketId(rawTid, "ticketId");
      const explicitProject = parseProjectIdFlag(options.project);

      await runEngineCommand(
        env,
        options,
        async (client) => {
          const projectId = await resolveProjectId(client, explicitProject);
          const state = await client.getProjectState(projectId);
          const view = state.tickets.find((entry) => entry.ticket.id === ticketId);
          if (view === undefined) {
            throw new EeveeApiError(404, {
              code: "ticket_not_found",
              message: `Unknown ticket ${ticketId}`,
            });
          }
          const pendingInbox = state.inbox.filter(
            (item) => item.status === "pending" && item.ticketId === view.ticket.id,
          );
          const allowedActions = availableTicketActions(view);
          return { ...view, allowedActions, pendingInbox };
        },
        (result) => formatTicketDetail(result, result.pendingInbox),
      );
    });

  ticketCommand
    .command("edit")
    .description("Edit a draft or open Ticket's title, body, or TODO items")
    .argument("<tid>", "Ticket ID (e.g. ticket-a1b2c3)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--title <text>", "Updated Ticket title")
    .option("--body <text>", "Updated markdown specification body")
    .option("--body-file <path>", "Read updated body from a file")
    .option("--expected-revision <n>", "Expected Ticket revision for optimistic concurrency")
    .option("--add-todo <text>", "Add a TODO item (repeatable)", collectRepeatedFlag)
    .option(
      "--update-todo <spec>",
      "Update a TODO item: <todoId>=<pending|in_progress|completed>[:<content>] (repeatable)",
      collectRepeatedFlag,
    )
    .option("--remove-todo <id>", "Remove a TODO item by ID (repeatable)", collectRepeatedFlag)
    .option("--json", "Output JSON")
    .action(
      async (
        rawTid: string,
        options: {
          project?: string;
          title?: string;
          body?: string;
          bodyFile?: string;
          expectedRevision?: string;
          addTodo?: string[];
          updateTodo?: string[];
          removeTodo?: string[];
          json?: boolean;
        },
      ) => {
        const ticketId = parseTicketId(rawTid, "ticketId");
        const explicitProject = parseProjectIdFlag(options.project);
        const title =
          options.title === undefined ? undefined : parseNonEmpty(options.title, "--title");
        const body = await readOptionalBody(options.body, options.bodyFile);
        const explicitRevision =
          options.expectedRevision === undefined
            ? undefined
            : parsePositiveIntFlag(options.expectedRevision, "--expected-revision");

        const todoOps: TicketTodoOp[] = [];
        for (const content of options.addTodo ?? []) {
          todoOps.push({ op: "add", content: parseNonEmpty(content, "--add-todo") });
        }
        for (const spec of options.updateTodo ?? []) {
          todoOps.push(parseTodoUpdateFlag(spec));
        }
        for (const rawTodoId of options.removeTodo ?? []) {
          todoOps.push({
            op: "remove",
            id: parseWithSchema(TodoIdSchema, rawTodoId, "--remove-todo"),
          });
        }

        if (title === undefined && body === undefined && todoOps.length === 0) {
          throw new Error(
            "Specify at least one edit option (--title, --body, --body-file, --add-todo, --update-todo, or --remove-todo).",
          );
        }

        await runEngineCommand(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            let expectedRevision = explicitRevision;
            if (expectedRevision === undefined) {
              const state = await client.getProjectState(projectId);
              const current = state.tickets.find((entry) => entry.ticket.id === ticketId);
              if (current === undefined) {
                throw new EeveeApiError(404, {
                  code: "ticket_not_found",
                  message: `Unknown ticket ${ticketId}`,
                });
              }
              expectedRevision = current.ticket.revision;
            }

            const input: EditTicketRequest = {
              expectedRevision,
              ...(title === undefined ? {} : { title }),
              ...(body === undefined ? {} : { body }),
              ...(todoOps.length === 0 ? {} : { todoOps }),
            };
            return client.editTicket(projectId, ticketId, input);
          },
          (response) => formatTicketActionSummary("Updated", response.ticket),
        );
      },
    );

  ticketCommand
    .command("delete")
    .description("Delete a draft Ticket")
    .argument("<tid>", "Ticket ID (e.g. ticket-a1b2c3)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--json", "Output JSON")
    .action(async (rawTid: string, options: { project?: string; json?: boolean }) => {
      const ticketId = parseTicketId(rawTid, "ticketId");
      const explicitProject = parseProjectIdFlag(options.project);
      await runEngineCommand(
        env,
        options,
        async (client) => {
          const projectId = await resolveProjectId(client, explicitProject);
          return client.deleteTicket(projectId, ticketId);
        },
        (response) => `Deleted draft ticket ${response.id}`,
      );
    });

  ticketCommand
    .command("start")
    .description("Start execution of a draft Ticket")
    .argument("<tid>", "Ticket ID (e.g. ticket-a1b2c3)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--prompt <text>", "Additional dispatch instructions")
    .option("--cwd <dir>", "Working directory (relative to project workspace or absolute)")
    .option("--profile <id>", "Model profile ID")
    .option("--model <provider/modelId>", "Model override")
    .option("--json", "Output JSON")
    .action(
      async (
        rawTid: string,
        options: {
          project?: string;
          prompt?: string;
          cwd?: string;
          profile?: string;
          model?: string;
          json?: boolean;
        },
      ) => {
        const ticketId = parseTicketId(rawTid, "ticketId");
        const explicitProject = parseProjectIdFlag(options.project);
        const cwd = options.cwd === undefined ? undefined : parseNonEmpty(options.cwd, "--cwd");
        const profile =
          options.profile === undefined ? undefined : parseNonEmpty(options.profile, "--profile");
        const model =
          options.model === undefined ? undefined : parseModelFlag(options.model, "--model");

        const input: StartTicketRequest = {
          ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(profile === undefined ? {} : { profile }),
          ...(model === undefined ? {} : { model }),
        };

        await runEngineCommand(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            return client.startTicket(projectId, ticketId, input);
          },
          (response) => formatTicketActionSummary("Started", response.ticket),
        );
      },
    );

  const registerSimpleAction = (
    name: string,
    description: string,
    verb: string,
    call: (
      client: Parameters<Parameters<typeof runEngineCommand>[2]>[0],
      projectId: string,
      ticketId: TicketId,
    ) => Promise<{ readonly ticket: Parameters<typeof formatTicketActionSummary>[1] }>,
  ) => {
    ticketCommand
      .command(name)
      .description(description)
      .argument("<tid>", "Ticket ID (e.g. ticket-a1b2c3)")
      .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
      .option("--json", "Output JSON")
      .action(async (rawTid: string, options: { project?: string; json?: boolean }) => {
        const ticketId = parseTicketId(rawTid, "ticketId");
        const explicitProject = parseProjectIdFlag(options.project);
        await runEngineCommand(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            return call(client, projectId, ticketId);
          },
          (response) => formatTicketActionSummary(verb, response.ticket),
        );
      });
  };

  registerSimpleAction("pause", "Pause a running open Ticket", "Paused", (c, p, t) =>
    c.pauseTicket(p, t),
  );
  registerSimpleAction("retry", "Retry a failed open Ticket", "Retried", (c, p, t) =>
    c.retryTicket(p, t),
  );
  registerSimpleAction(
    "fork",
    "Fork a done or cancelled Ticket into a new draft",
    "Forked into",
    (c, p, t) => c.forkTicket(p, t),
  );

  for (const [name, description, verb] of [
    ["accept", "Accept and close an open Ticket as done", "Accepted"],
    ["cancel", "Cancel and close an open Ticket", "Cancelled"],
  ] as const) {
    ticketCommand
      .command(name)
      .description(description)
      .argument("<tid>", "Ticket ID (e.g. ticket-a1b2c3)")
      .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
      .option("--note <text>", "Optional closing note")
      .option("--json", "Output JSON")
      .action(
        async (rawTid: string, options: { project?: string; note?: string; json?: boolean }) => {
          const ticketId = parseTicketId(rawTid, "ticketId");
          const explicitProject = parseProjectIdFlag(options.project);
          const input = options.note === undefined ? undefined : { note: options.note };
          await runEngineCommand(
            env,
            options,
            async (client) => {
              const projectId = await resolveProjectId(client, explicitProject);
              return name === "accept"
                ? client.acceptTicket(projectId, ticketId, input)
                : client.cancelTicket(projectId, ticketId, input);
            },
            (response) => formatTicketActionSummary(verb, response.ticket),
          );
        },
      );
  }

  ticketCommand
    .command("compact")
    .description("Compact an open Ticket's conversation context")
    .argument("<tid>", "Ticket ID (e.g. ticket-a1b2c3)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--instructions <text>", "Optional compaction focus instructions")
    .option("--json", "Output JSON")
    .action(
      async (
        rawTid: string,
        options: { project?: string; instructions?: string; json?: boolean },
      ) => {
        const ticketId = parseTicketId(rawTid, "ticketId");
        const explicitProject = parseProjectIdFlag(options.project);
        const input =
          options.instructions === undefined ? undefined : { instructions: options.instructions };
        await runEngineCommand(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            return client.compactTicket(projectId, ticketId, input);
          },
          () => `Requested compaction for ticket ${ticketId}`,
        );
      },
    );
}
