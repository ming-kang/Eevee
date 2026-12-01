import { connectLocalEngine } from "@eevee/engine";
import type { TicketId } from "@eevee/protocol";
import type { Command } from "commander";
import {
  addTaskReadOptions,
  parseNonEmptyTaskId,
  parsePositiveIntFlag,
  parseProjectIdFlag,
  parseTaskReadCommonOptions,
  parseTicketId,
} from "../args.ts";
import {
  resolveProjectId,
  runEngineCommand,
  runStreamCommand,
  withSignalAbort,
} from "../command-helpers.ts";
import { ConversationWatchRenderer, formatTaskOutput, TaskWatchRenderer } from "../format.ts";

export function registerLogsCommands(program: Command, env: NodeJS.ProcessEnv): void {
  const logsCommand = program
    .command("logs")
    .description("Stream a Ticket or Router conversation, or read/follow a Ticket task log")
    .argument("<tid>", 'Ticket ID (e.g. ticket-a1b2c3) or "router"')
    .argument("[taskId]", "Optional background task ID (e.g. task-1)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--follow", "Follow live stream (default)")
    .option("--no-follow", "Read current snapshot/log once and exit")
    .option("--from <entryId>", "Resume conversation from entry ID (inclusive)")
    .option("--last-event-id <entryId>", "Resume conversation strictly after event ID");
  addTaskReadOptions(logsCommand, { includeEndByte: true })
    .option("--json", "Output JSON (or NDJSON when following)")
    .action(
      async (
        rawTid: string,
        rawTaskId: string | undefined,
        options: {
          project?: string;
          follow?: boolean;
          from?: string;
          lastEventId?: string;
          mode?: string;
          bytes?: string;
          sinceBytes?: string;
          endByte?: string;
          filter?: string;
          context?: string;
          json?: boolean;
        },
      ) => {
        const isRouter = rawTid === "router";
        const ticketId: TicketId | undefined = isRouter ? undefined : parseTicketId(rawTid, "tid");
        const explicitProject = parseProjectIdFlag(options.project);

        if (rawTaskId !== undefined) {
          if (isRouter || ticketId === undefined) {
            throw new Error(
              "Router does not have background tasks; specify a ticket ID when passing [taskId].",
            );
          }
          if (options.from !== undefined || options.lastEventId !== undefined) {
            throw new Error(
              "--from and --last-event-id apply only to conversation logs, not task logs.",
            );
          }
          const taskId = parseNonEmptyTaskId(rawTaskId);
          const taskOpts = parseTaskReadCommonOptions(options);
          const readOnce =
            options.follow === false ||
            taskOpts.endByte !== undefined ||
            taskOpts.filter !== undefined;

          if (readOnce) {
            await runEngineCommand(
              env,
              options,
              async (client) => {
                const projectId = await resolveProjectId(client, explicitProject);
                return client.readTicketTask(projectId, ticketId, taskId, taskOpts);
              },
              (response) => formatTaskOutput(ticketId, response),
            );
            return;
          }

          const { client } = await connectLocalEngine(env);
          const projectId = await resolveProjectId(client, explicitProject);
          const renderer = new TaskWatchRenderer((chunk) => process.stdout.write(chunk), {
            ticketId,
          });
          await runStreamCommand(
            env,
            options,
            (streamClient, signal) =>
              streamClient.streamTicketTask(projectId, ticketId, taskId, {
                ...(taskOpts.mode === undefined ? {} : { mode: taskOpts.mode }),
                ...(taskOpts.bytes === undefined ? {} : { bytes: taskOpts.bytes }),
                ...(taskOpts.sinceBytes === undefined ? {} : { sinceBytes: taskOpts.sinceBytes }),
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
          return;
        }

        if (
          options.mode !== undefined ||
          options.bytes !== undefined ||
          options.sinceBytes !== undefined ||
          options.endByte !== undefined ||
          options.filter !== undefined ||
          options.context !== undefined
        ) {
          throw new Error(
            "Task log flags (--mode, --bytes, --since-bytes, --end-byte, --filter, --context) require [taskId].",
          );
        }

        const from =
          options.from === undefined ? undefined : parsePositiveIntFlag(options.from, "--from");
        const lastEventId =
          options.lastEventId === undefined
            ? undefined
            : parsePositiveIntFlag(options.lastEventId, "--last-event-id");
        const follow = options.follow !== false;

        const { client } = await connectLocalEngine(env);
        const projectId = await resolveProjectId(client, explicitProject);
        const streamOpts = (signal: AbortSignal) => ({
          ...(from === undefined ? {} : { from }),
          ...(lastEventId === undefined ? {} : { lastEventId }),
          signal,
        });

        const renderer = new ConversationWatchRenderer((chunk) => process.stdout.write(chunk), {
          writeError: (chunk) => process.stderr.write(chunk),
        });

        if (!follow) {
          await withSignalAbort(async (signal, controller) => {
            const stream = isRouter
              ? client.streamRouter(projectId, streamOpts(signal))
              : client.streamTicket(projectId, ticketId as TicketId, streamOpts(signal));
            for await (const event of stream) {
              if (options.json) {
                process.stdout.write(`${JSON.stringify(event)}\n`);
              } else if (event.type === "snapshot") {
                renderer.onSnapshot(event.view);
                renderer.onEnd();
              } else if (event.type === "failed") {
                renderer.onFailed(event.message);
              } else if (event.type === "end") {
                renderer.onEnd();
              }
              controller.abort();
              break;
            }
          });
          return;
        }

        await runStreamCommand(
          env,
          options,
          (streamClient, signal) =>
            isRouter
              ? streamClient.streamRouter(projectId, streamOpts(signal))
              : streamClient.streamTicket(projectId, ticketId as TicketId, streamOpts(signal)),
          (event) => {
            if (event.type === "snapshot") {
              renderer.onSnapshot(event.view);
            } else if (event.type === "patch") {
              renderer.onPatch(event.view);
            } else if (event.type === "failed") {
              renderer.onFailed(event.message);
            } else if (event.type === "end") {
              renderer.onEnd();
            }
          },
        );
      },
    );
}
