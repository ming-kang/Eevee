import type { TaskReadMode, TicketId } from "@eevee/protocol";
import { type JsonOptions, runProjectStreamCommand } from "./command-helpers.ts";
import { TaskWatchRenderer } from "./format.ts";

export type StreamTicketTaskOptions = JsonOptions & {
  readonly explicitProject?: string;
  readonly ticketId: TicketId;
  readonly taskId: string;
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly filter?: string;
  readonly contextLines?: number;
};

export async function streamTicketTask(
  env: NodeJS.ProcessEnv,
  options: StreamTicketTaskOptions,
): Promise<void> {
  const renderer = new TaskWatchRenderer((chunk) => process.stdout.write(chunk), {
    ticketId: options.ticketId,
    ...(options.filter === undefined ? {} : { filter: options.filter }),
    ...(options.contextLines === undefined ? {} : { contextLines: options.contextLines }),
  });

  await runProjectStreamCommand(
    env,
    options,
    options.explicitProject,
    (client, projectId, signal) =>
      client.streamTicketTask(projectId, options.ticketId, options.taskId, {
        ...(options.mode === undefined ? {} : { mode: options.mode }),
        ...(options.bytes === undefined ? {} : { bytes: options.bytes }),
        ...(options.sinceBytes === undefined ? {} : { sinceBytes: options.sinceBytes }),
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
}
