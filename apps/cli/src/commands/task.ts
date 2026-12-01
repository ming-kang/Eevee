import { connectLocalEngine } from "@eevee/engine";
import {
  type ListProjectTasksResponse,
  type ListTicketTasksResponse,
  ProjectIdSchema,
  parseWithSchema,
  type TaskListStatusFilter,
  TaskListStatusFilterSchema,
  type TicketId,
  TicketIdSchema,
  validateWithSchema,
} from "@eevee/protocol";
import type { Command } from "commander";
import {
  addTaskReadOptions,
  parseNonEmptyTaskId,
  parsePositiveIntFlag,
  parseProjectIdFlag,
  parseTaskReadCommonOptions,
  parseTicketId,
} from "../args.ts";
import { resolveProjectId, runEngineCommand, runStreamCommand } from "../command-helpers.ts";
import { formatTaskList, formatTaskOutput, TaskWatchRenderer } from "../format.ts";

function resolveTaskListArgs(
  arg1: string | undefined,
  arg2: string | undefined,
  projectFlag: string | undefined,
): { readonly explicitProject?: string; readonly ticketId?: TicketId } {
  const flagProject = parseProjectIdFlag(projectFlag);
  if (arg1 === undefined && arg2 === undefined) {
    return { ...(flagProject === undefined ? {} : { explicitProject: flagProject }) };
  }
  if (arg2 !== undefined) {
    if (flagProject !== undefined) {
      throw new Error("Cannot specify both positional <project> and -p/--project");
    }
    return {
      explicitProject: parseWithSchema(ProjectIdSchema, arg1, "project"),
      ticketId: parseTicketId(arg2, "ticket"),
    };
  }
  if (flagProject !== undefined) {
    return {
      explicitProject: flagProject,
      ticketId: parseTicketId(arg1 ?? "", "ticket"),
    };
  }
  const ticketCheck = validateWithSchema(TicketIdSchema, arg1);
  if (ticketCheck.ok) {
    return { ticketId: ticketCheck.value };
  }
  return { explicitProject: parseWithSchema(ProjectIdSchema, arg1, "project") };
}

function resolveTaskTargetArgs(
  a1: string,
  a2: string,
  a3: string | undefined,
  projectFlag: string | undefined,
): { readonly explicitProject?: string; readonly ticketId: TicketId; readonly taskId: string } {
  const flagProject = parseProjectIdFlag(projectFlag);
  if (a3 !== undefined) {
    if (flagProject !== undefined) {
      throw new Error("Cannot specify both positional <project> and -p/--project");
    }
    return {
      explicitProject: parseWithSchema(ProjectIdSchema, a1, "project"),
      ticketId: parseTicketId(a2, "ticket"),
      taskId: parseNonEmptyTaskId(a3),
    };
  }
  return {
    ...(flagProject === undefined ? {} : { explicitProject: flagProject }),
    ticketId: parseTicketId(a1, "ticket"),
    taskId: parseNonEmptyTaskId(a2),
  };
}

export function registerTaskCommands(program: Command, env: NodeJS.ProcessEnv): void {
  const taskCommand = program
    .command("task")
    .description("Inspect and control Ticket background tasks");

  taskCommand
    .command("list")
    .description("List background tasks for a project or Ticket")
    .argument("[projectOrTicket]", "Project ID or Ticket ID")
    .argument("[ticket]", "Ticket ID (e.g. ticket-a1b2c3)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--status <status>", "Filter by status: all, active, or finished")
    .option("--limit <n>", "Maximum number of tasks to return")
    .option("--json", "Output JSON")
    .action(
      async (
        arg1: string | undefined,
        arg2: string | undefined,
        options: { project?: string; status?: string; limit?: string; json?: boolean },
      ) => {
        const { explicitProject, ticketId } = resolveTaskListArgs(arg1, arg2, options.project);
        const status: TaskListStatusFilter | undefined =
          options.status === undefined
            ? undefined
            : parseWithSchema(TaskListStatusFilterSchema, options.status, "--status");
        const limit =
          options.limit === undefined ? undefined : parsePositiveIntFlag(options.limit, "--limit");
        const query = {
          ...(status === undefined ? {} : { status }),
          ...(limit === undefined ? {} : { limit }),
        };

        await runEngineCommand<ListTicketTasksResponse | ListProjectTasksResponse>(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            return ticketId !== undefined
              ? client.listTicketTasks(projectId, ticketId, query)
              : client.listProjectTasks(projectId, query);
          },
          (response) => formatTaskList(response.tasks, { showTicket: ticketId === undefined }),
        );
      },
    );

  const taskReadCommand = taskCommand
    .command("read")
    .description("Read output from a Ticket background task")
    .argument("<projectOrTicket>", "Project ID (3-arg form) or Ticket ID (2-arg form)")
    .argument("<ticketOrTaskId>", "Ticket ID (3-arg form) or Task ID (2-arg form)")
    .argument("[taskId]", "Task ID (3-arg form)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)");
  addTaskReadOptions(taskReadCommand, { includeEndByte: true })
    .option("--json", "Output JSON")
    .action(
      async (
        a1: string,
        a2: string,
        a3: string | undefined,
        options: {
          project?: string;
          mode?: string;
          bytes?: string;
          sinceBytes?: string;
          endByte?: string;
          filter?: string;
          context?: string;
          json?: boolean;
        },
      ) => {
        const { explicitProject, ticketId, taskId } = resolveTaskTargetArgs(
          a1,
          a2,
          a3,
          options.project,
        );
        const parsed = parseTaskReadCommonOptions(options);

        await runEngineCommand(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            return client.readTicketTask(projectId, ticketId, taskId, parsed);
          },
          (response) => formatTaskOutput(ticketId, response),
        );
      },
    );

  const taskWatchCommand = taskCommand
    .command("watch")
    .description("Stream live output and status for a Ticket background task")
    .argument("<projectOrTicket>", "Project ID (3-arg form) or Ticket ID (2-arg form)")
    .argument("<ticketOrTaskId>", "Ticket ID (3-arg form) or Task ID (2-arg form)")
    .argument("[taskId]", "Task ID (3-arg form)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)");
  addTaskReadOptions(taskWatchCommand)
    .option("--json", "Output NDJSON stream events")
    .action(
      async (
        a1: string,
        a2: string,
        a3: string | undefined,
        options: {
          project?: string;
          mode?: string;
          bytes?: string;
          sinceBytes?: string;
          filter?: string;
          context?: string;
          json?: boolean;
        },
      ) => {
        const { explicitProject, ticketId, taskId } = resolveTaskTargetArgs(
          a1,
          a2,
          a3,
          options.project,
        );
        const parsed = parseTaskReadCommonOptions(options);
        const renderer = new TaskWatchRenderer((chunk) => process.stdout.write(chunk), {
          ticketId,
          ...(parsed.filter === undefined ? {} : { filter: parsed.filter }),
          ...(parsed.contextLines === undefined ? {} : { contextLines: parsed.contextLines }),
        });

        const { client } = await connectLocalEngine(env);
        const projectId = await resolveProjectId(client, explicitProject);

        await runStreamCommand(
          env,
          options,
          (streamClient, signal) =>
            streamClient.streamTicketTask(projectId, ticketId, taskId, {
              ...(parsed.mode === undefined ? {} : { mode: parsed.mode }),
              ...(parsed.bytes === undefined ? {} : { bytes: parsed.bytes }),
              ...(parsed.sinceBytes === undefined ? {} : { sinceBytes: parsed.sinceBytes }),
              signal,
            }),
          (event) => {
            if (event.type === "snapshot") {
              renderer.onSnapshot(event.task, event.output);
            } else if (event.type === "chunk") {
              renderer.onChunk(event.text);
            } else if (event.type === "status") {
              renderer.onStatus(event.task);
            } else if (event.type === "end") {
              renderer.onEnd(event);
            }
          },
        );
      },
    );

  taskCommand
    .command("kill")
    .description("Kill a running Ticket background task")
    .argument("<projectOrTicket>", "Project ID (3-arg form) or Ticket ID (2-arg form)")
    .argument("<ticketOrTaskId>", "Ticket ID (3-arg form) or Task ID (2-arg form)")
    .argument("[taskId]", "Task ID (3-arg form)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--json", "Output JSON")
    .action(
      async (
        a1: string,
        a2: string,
        a3: string | undefined,
        options: { project?: string; json?: boolean },
      ) => {
        const { explicitProject, ticketId, taskId } = resolveTaskTargetArgs(
          a1,
          a2,
          a3,
          options.project,
        );
        await runEngineCommand(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            return client.killTicketTask(projectId, ticketId, taskId);
          },
          (response) => {
            const reason =
              response.task.cancelReason === undefined
                ? ""
                : `, reason: ${response.task.cancelReason}`;
            return `Killed task ${response.task.id} on ${ticketId} (status: ${response.task.status}${reason})`;
          },
        );
      },
    );
}
