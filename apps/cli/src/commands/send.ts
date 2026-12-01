import { connectLocalEngine } from "@eevee/engine";
import {
  type ApiError,
  type ModelChoice,
  parseConversationView,
  type RunFailureSummary,
  type TicketId,
} from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import type { Command } from "commander";
import { parseModelFlag, parseNonEmpty, parseProjectIdFlag, parseTicketId } from "../args.ts";
import {
  CliExitError,
  EXIT_CANCELLED,
  EXIT_ERROR,
  EXIT_SIGINT,
  formatApiError,
  printResult,
  resolveProjectId,
  runEngineCommand,
  runStreamCommand,
} from "../command-helpers.ts";
import {
  ConversationWatchRenderer,
  extractAssistantEntryText,
  formatProjectState,
  isAssistantEntry,
} from "../format.ts";

function failureKey(failure: RunFailureSummary | undefined): string | undefined {
  if (failure === undefined) return undefined;
  return `${failure.reason}\0${failure.detail ?? ""}`;
}

function writeStructuredFailure(
  error: ApiError,
  json: boolean,
  stderr: NodeJS.WritableStream,
): void {
  if (json) {
    stderr.write(`${JSON.stringify({ error }, null, 2)}\n`);
  } else {
    stderr.write(`${formatApiError(error)}\n`);
  }
}

export type SendAndWaitOptions = {
  readonly client: EeveeClient;
  readonly projectId: string;
  readonly text: string;
  readonly ticketId?: TicketId;
  readonly profile?: string;
  readonly model?: ModelChoice;
  readonly json?: boolean;
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
};

export async function sendAndWait(options: SendAndWaitOptions): Promise<void> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const json = options.json === true;

  const controller = new AbortController();
  let sigintReceived = false;
  const onSigint = () => {
    sigintReceived = true;
    controller.abort();
  };
  const onSigterm = () => {
    controller.abort();
  };
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  const createFailure = (
    exitCode: number,
    code: string,
    message: string,
    detail?: string,
  ): CliExitError => {
    writeStructuredFailure(
      { code, message, ...(detail === undefined ? {} : { detail }) },
      json,
      stderr,
    );
    return new CliExitError(exitCode, "", { printed: true });
  };

  const stream =
    options.ticketId === undefined
      ? options.client.streamRouter(options.projectId, { signal: controller.signal })
      : options.client.streamTicket(options.projectId, options.ticketId, {
          signal: controller.signal,
        });
  const iterator = stream[Symbol.asyncIterator]();

  try {
    const first = await iterator.next();
    if (first.done) {
      if (sigintReceived) throw new CliExitError(EXIT_SIGINT, "", { printed: true });
      throw createFailure(
        EXIT_ERROR,
        "stream_ended",
        "Conversation stream ended before initial snapshot",
      );
    }

    const firstEvent = first.value;
    if (firstEvent.type === "failed") {
      throw createFailure(EXIT_ERROR, "stream_failed", firstEvent.message);
    }
    if (firstEvent.type === "end") {
      if (sigintReceived) throw new CliExitError(EXIT_SIGINT, "", { printed: true });
      if (firstEvent.reason === "aborted") {
        throw createFailure(
          EXIT_CANCELLED,
          "aborted",
          firstEvent.message ?? "Conversation stream aborted",
        );
      }
      throw createFailure(
        EXIT_ERROR,
        "stream_ended",
        firstEvent.message
          ? `Conversation stream ended (${firstEvent.reason}): ${firstEvent.message}`
          : `Conversation stream ended unexpectedly (${firstEvent.reason})`,
      );
    }

    const initialView = firstEvent.view;
    const baselineEntryIds = new Set(initialView.entries.map((entry) => entry.id));
    const baselineMaxEntryId = initialView.entries.at(-1)?.id ?? initialView.before ?? 0;
    let baselineFailureKey = failureKey(parseConversationView(initialView).live.runFailure);
    let sawActivity = false;

    const renderer = json
      ? undefined
      : new ConversationWatchRenderer((chunk) => stdout.write(chunk), {
          writeError: (chunk) => stderr.write(chunk),
          initialEntryIds: baselineEntryIds,
          suppressInitialRunFailure: true,
          emitRunFailures: false,
          showUserMessages: false,
        });

    if (options.ticketId === undefined) {
      await options.client.sendRouterMessage(
        options.projectId,
        { text: options.text },
        controller.signal,
      );
    } else {
      await options.client.sendTicketMessage(
        options.projectId,
        options.ticketId,
        {
          text: options.text,
          ...(options.profile === undefined ? {} : { profile: options.profile }),
          ...(options.model === undefined ? {} : { model: options.model }),
        },
        controller.signal,
      );
    }

    for (;;) {
      const step = await iterator.next();
      if (step.done) {
        renderer?.onEnd();
        if (sigintReceived) throw new CliExitError(EXIT_SIGINT, "", { printed: true });
        if (controller.signal.aborted) {
          throw createFailure(EXIT_CANCELLED, "aborted", "Wait cancelled");
        }
        throw createFailure(
          EXIT_ERROR,
          "stream_ended",
          "Conversation stream closed before response completed",
        );
      }

      const event = step.value;
      if (event.type === "failed") {
        renderer?.onEnd();
        throw createFailure(EXIT_ERROR, "stream_failed", event.message);
      }
      if (event.type === "end") {
        renderer?.onEnd();
        if (sigintReceived) throw new CliExitError(EXIT_SIGINT, "", { printed: true });
        if (event.reason === "aborted") {
          throw createFailure(
            EXIT_CANCELLED,
            "aborted",
            event.message ?? "Conversation stream aborted",
          );
        }
        throw createFailure(
          EXIT_ERROR,
          "stream_ended",
          event.message
            ? `Conversation stream ended (${event.reason}): ${event.message}`
            : `Conversation stream ended unexpectedly (${event.reason})`,
        );
      }

      if (event.type === "snapshot") {
        renderer?.onSnapshot(event.view);
      } else {
        renderer?.onPatch(event.view);
      }

      const parsed = parseConversationView(event.view);
      const newEntries = event.view.entries.filter(
        (entry) => entry.id > baselineMaxEntryId && !baselineEntryIds.has(entry.id),
      );
      const currentFailure = parsed.live.runFailure;
      const currentFailureKey = failureKey(currentFailure);
      const runFailureCleared = baselineFailureKey !== undefined && currentFailureKey === undefined;
      const runFailureChanged =
        currentFailureKey !== undefined && currentFailureKey !== baselineFailureKey;

      if (parsed.live.busy || runFailureCleared || runFailureChanged || newEntries.length > 0) {
        sawActivity = true;
      }
      if (parsed.live.busy || runFailureCleared || newEntries.length > 0) {
        baselineFailureKey = undefined;
      }

      const settled =
        !parsed.live.busy &&
        parsed.queuedInputs.length === 0 &&
        parsed.live.activeTools.length === 0;
      if (!settled || !sawActivity) continue;

      if (currentFailure !== undefined && currentFailureKey !== baselineFailureKey) {
        renderer?.onEnd();
        if (currentFailure.reason === "aborted") {
          throw createFailure(
            EXIT_CANCELLED,
            "aborted",
            currentFailure.detail ?? "Run was aborted",
          );
        }
        throw createFailure(
          EXIT_ERROR,
          currentFailure.reason,
          currentFailure.detail ?? `Run failed (${currentFailure.reason})`,
        );
      }

      const newAssistantEntries = newEntries.filter(isAssistantEntry);
      if (newAssistantEntries.length === 0) continue;

      const lastEntry = newAssistantEntries.at(-1);
      const lastAssistantMsg = lastEntry?.model
        ?.filter((message) => message.role === "assistant")
        .at(-1);
      renderer?.onEnd();

      if (lastAssistantMsg?.stopReason === "error") {
        throw createFailure(
          EXIT_ERROR,
          "model_error",
          lastAssistantMsg.errorMessage || "Model generation failed",
        );
      }
      if (lastAssistantMsg?.stopReason === "aborted") {
        throw createFailure(EXIT_CANCELLED, "aborted", "Run was aborted");
      }

      const textOut = newAssistantEntries
        .map(extractAssistantEntryText)
        .filter((part) => part.length > 0)
        .join("\n");
      if (json) {
        stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              projectId: options.projectId,
              target: options.ticketId ?? "router",
              ...(lastEntry === undefined ? {} : { entryId: lastEntry.id }),
              ...(lastAssistantMsg?.stopReason === undefined
                ? {}
                : { stopReason: lastAssistantMsg.stopReason }),
              text: textOut,
            },
            null,
            2,
          )}\n`,
        );
      }
      return;
    }
  } catch (error) {
    if (error instanceof CliExitError) throw error;
    if (sigintReceived) {
      throw new CliExitError(EXIT_SIGINT, "", { printed: true });
    }
    if (controller.signal.aborted) {
      throw createFailure(EXIT_CANCELLED, "aborted", "Wait cancelled");
    }
    throw error;
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    controller.abort();
    await iterator.return?.(undefined).catch(() => undefined);
  }
}

export function registerSendAndStateCommands(program: Command, env: NodeJS.ProcessEnv): void {
  program
    .command("send")
    .description("Send a message to a project's Router or an open Ticket")
    .argument("<text>", "Message text")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("-t, --ticket <ticket>", "Target Ticket ID (defaults to Router)")
    .option("--profile <id>", "Model profile ID override (Ticket only)")
    .option("--model <provider/modelId>", "Model override (Ticket only)")
    .option("--wait", "Stream output and wait until the run finishes")
    .option("--json", "Output JSON")
    .action(
      async (
        rawText: string,
        options: {
          project?: string;
          ticket?: string;
          profile?: string;
          model?: string;
          wait?: boolean;
          json?: boolean;
        },
      ) => {
        const text = parseNonEmpty(rawText, "text");
        const explicitProject = parseProjectIdFlag(options.project);
        const ticketId =
          options.ticket === undefined ? undefined : parseTicketId(options.ticket, "--ticket");
        if (
          ticketId === undefined &&
          (options.profile !== undefined || options.model !== undefined)
        ) {
          throw new Error("--profile and --model require --ticket <tid>");
        }
        const profile =
          options.profile === undefined ? undefined : parseNonEmpty(options.profile, "--profile");
        const model =
          options.model === undefined ? undefined : parseModelFlag(options.model, "--model");

        const { client } = await connectLocalEngine(env);
        const projectId = await resolveProjectId(client, explicitProject);

        if (options.wait) {
          await sendAndWait({
            client,
            projectId,
            text,
            ...(ticketId === undefined ? {} : { ticketId }),
            ...(profile === undefined ? {} : { profile }),
            ...(model === undefined ? {} : { model }),
            json: options.json,
          });
          return;
        }

        if (ticketId === undefined) {
          const response = await client.sendRouterMessage(projectId, { text });
          printResult(response, options, () => `Sent message to router (${projectId})`);
          return;
        }

        const response = await client.sendTicketMessage(projectId, ticketId, {
          text,
          ...(profile === undefined ? {} : { profile }),
          ...(model === undefined ? {} : { model }),
        });
        printResult(
          response,
          options,
          (res) =>
            `Sent message to ${res.ticket.ticket.id} (activity: ${res.ticket.activity ?? "idle"})`,
        );
      },
    );

  program
    .command("state")
    .description("Show or watch a project's live state (Router, Tickets, and Inbox)")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("--watch", "Stream live state updates")
    .option("--json", "Output JSON (or NDJSON with --watch)")
    .action(async (options: { project?: string; watch?: boolean; json?: boolean }) => {
      const explicitProject = parseProjectIdFlag(options.project);
      if (!options.watch) {
        await runEngineCommand(
          env,
          options,
          async (client) => {
            const projectId = await resolveProjectId(client, explicitProject);
            return client.getProjectState(projectId);
          },
          formatProjectState,
        );
        return;
      }

      const { client } = await connectLocalEngine(env);
      const projectId = await resolveProjectId(client, explicitProject);
      await runStreamCommand(
        env,
        options,
        (streamClient, signal) => streamClient.streamProjectState(projectId, { signal }),
        (event) => {
          if (event.type === "state") {
            console.log(formatProjectState(event.state));
            console.log("---");
          } else if (event.type === "removed") {
            console.log(`[removed] Project ${event.projectId} was removed.`);
          } else if (event.type === "end") {
            const suffix = event.message ? `: ${event.message}` : "";
            console.log(`[end] ${event.reason}${suffix}`);
          }
        },
      );
    });

  program
    .command("pause")
    .description("Pause a running Router or Ticket conversation")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("-t, --ticket <ticket>", "Target Ticket ID (defaults to Router)")
    .option("--json", "Output JSON")
    .action(async (options: { project?: string; ticket?: string; json?: boolean }) => {
      const explicitProject = parseProjectIdFlag(options.project);
      const ticketId =
        options.ticket === undefined ? undefined : parseTicketId(options.ticket, "--ticket");
      await runEngineCommand(
        env,
        options,
        async (client) => {
          const projectId = await resolveProjectId(client, explicitProject);
          if (ticketId === undefined) {
            return client.pauseRouter(projectId);
          }
          return client.pauseTicket(projectId, ticketId);
        },
        (result) =>
          "ticket" in result
            ? `Paused ${result.ticket.ticket.id} (activity: ${result.ticket.activity ?? "idle"})`
            : "Paused router",
      );
    });

  program
    .command("retry")
    .description("Retry a failed Router or Ticket conversation")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .option("-t, --ticket <ticket>", "Target Ticket ID (defaults to Router)")
    .option("--json", "Output JSON")
    .action(async (options: { project?: string; ticket?: string; json?: boolean }) => {
      const explicitProject = parseProjectIdFlag(options.project);
      const ticketId =
        options.ticket === undefined ? undefined : parseTicketId(options.ticket, "--ticket");
      await runEngineCommand(
        env,
        options,
        async (client) => {
          const projectId = await resolveProjectId(client, explicitProject);
          if (ticketId === undefined) {
            return client.retryRouter(projectId);
          }
          return client.retryTicket(projectId, ticketId);
        },
        (result) =>
          "ticket" in result
            ? `Retried ${result.ticket.ticket.id} (epoch ${result.ticket.ticket.execution?.epoch ?? 1}, activity: ${result.ticket.activity ?? "running"})`
            : "Retried router",
      );
    });
}
