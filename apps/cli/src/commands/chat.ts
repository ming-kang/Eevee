import { createInterface } from "node:readline";
import { connectLocalEngine } from "@eevee/engine";
import { parseConversationView } from "@eevee/protocol";
import type { EeveeClient } from "@eevee/protocol/client";
import type { Command } from "commander";
import { parseProjectIdFlag } from "../args.ts";
import {
  CliExitError,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_SIGINT,
  formatCliError,
  resolveProjectId,
} from "../command-helpers.ts";
import { ConversationWatchRenderer, formatInboxList, formatProjectState } from "../format.ts";

export type ChatStreams = {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
  readonly stderr?: NodeJS.WritableStream;
  readonly isTTY?: boolean;
};

export type RunChatSessionOptions = {
  readonly client: EeveeClient;
  readonly projectId: string;
  readonly streams?: ChatStreams;
};

const CHAT_HELP = [
  "Slash commands:",
  "  /pause                  Pause the running Router turn",
  "  /retry                  Retry a failed Router turn",
  "  /compact [instructions] Compact Router conversation context",
  "  /state                  Show current project state",
  "  /inbox                  List pending Inbox items",
  "  /help                   Show this help",
  "  /exit                   Leave chat",
].join("\n");

export async function runChatSession(options: RunChatSessionOptions): Promise<number> {
  const stdin = options.streams?.stdin ?? process.stdin;
  const stdout = options.streams?.stdout ?? process.stdout;
  const stderr = options.streams?.stderr ?? process.stderr;
  const isTTY = options.streams?.isTTY ?? (stdin as { isTTY?: boolean }).isTTY === true;

  const streamAbort = new AbortController();
  const stream = options.client.streamRouter(options.projectId, { signal: streamAbort.signal });
  const iterator = stream[Symbol.asyncIterator]();

  const first = await iterator.next();
  if (first.done) {
    stderr.write("[stream_ended] Router stream ended before initial snapshot\n");
    return EXIT_ERROR;
  }
  if (first.value.type === "failed") {
    stderr.write(`[failed] ${first.value.message}\n`);
    return EXIT_ERROR;
  }
  if (first.value.type === "end") {
    const suffix = first.value.message ? `: ${first.value.message}` : "";
    stderr.write(`[stream_ended] Router stream ended (${first.value.reason}${suffix})\n`);
    return EXIT_ERROR;
  }

  const renderer = new ConversationWatchRenderer((chunk) => stdout.write(chunk), {
    writeError: (chunk) => stderr.write(chunk),
    showUserMessages: false,
  });

  const initialParsed = parseConversationView(first.value.view);
  const modelLabel = initialParsed.agent.modelLabel ? ` (${initialParsed.agent.modelLabel})` : "";
  stdout.write(
    `Connected to project ${options.projectId}${modelLabel}. Type /help for commands, /exit to quit.\n`,
  );
  renderer.onSnapshot(first.value.view);

  let closing = false;
  let interrupted = false;
  let streamFailed = false;

  const rl = createInterface({
    input: stdin,
    output: isTTY ? stdout : undefined,
    terminal: isTTY,
    prompt: "> ",
  });

  const handleSigint = () => {
    interrupted = true;
    closing = true;
    streamAbort.abort();
    rl.close();
  };

  rl.on("SIGINT", handleSigint);
  process.on("SIGINT", handleSigint);

  const streamLoop = (async () => {
    try {
      for (;;) {
        const step = await iterator.next();
        if (step.done) {
          renderer.onEnd();
          if (!closing) {
            streamFailed = true;
            stderr.write("[stream_ended] Router stream closed unexpectedly\n");
            rl.close();
          }
          return;
        }
        const event = step.value;
        if (event.type === "snapshot") {
          renderer.onSnapshot(event.view);
        } else if (event.type === "patch") {
          renderer.onPatch(event.view);
        } else if (event.type === "failed") {
          renderer.onFailed(event.message);
          if (!closing) {
            streamFailed = true;
            rl.close();
          }
          return;
        } else if (event.type === "end") {
          renderer.onEnd();
          if (!closing) {
            const suffix = event.message ? `: ${event.message}` : "";
            stderr.write(`[stream_ended] Router stream ended (${event.reason}${suffix})\n`);
            if (event.reason !== "ended" && event.reason !== "completed") {
              streamFailed = true;
            }
            rl.close();
          }
          return;
        }
      }
    } catch (error) {
      renderer.onEnd();
      if (!closing && !streamAbort.signal.aborted) {
        streamFailed = true;
        stderr.write(`${formatCliError(error, false)}\n`);
        rl.close();
      }
    }
  })();

  const handleLine = async (rawLine: string): Promise<boolean> => {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return true;

    if (trimmed.startsWith("/")) {
      const spaceIdx = trimmed.indexOf(" ");
      const command = (spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
      const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx + 1).trim();

      if (command === "/exit" || command === "/quit") {
        closing = true;
        return false;
      }
      if (command === "/help") {
        stdout.write(`${CHAT_HELP}\n`);
        return true;
      }

      try {
        if (command === "/pause") {
          await options.client.pauseRouter(options.projectId);
          stdout.write("Paused router.\n");
        } else if (command === "/retry") {
          await options.client.retryRouter(options.projectId);
          stdout.write("Retrying router.\n");
        } else if (command === "/compact") {
          await options.client.compactRouter(
            options.projectId,
            rest.length > 0 ? { instructions: rest } : undefined,
          );
          stdout.write("Compaction requested.\n");
        } else if (command === "/state") {
          const state = await options.client.getProjectState(options.projectId);
          stdout.write(`${formatProjectState(state)}\n`);
        } else if (command === "/inbox") {
          const state = await options.client.getProjectState(options.projectId);
          stdout.write(`${formatInboxList(state.inbox)}\n`);
        } else {
          stderr.write(`Unknown command "${command}". Type /help for available commands.\n`);
        }
      } catch (error) {
        stderr.write(`${formatCliError(error, false)}\n`);
      }
      return true;
    }

    try {
      await options.client.sendRouterMessage(options.projectId, { text: trimmed });
    } catch (error) {
      stderr.write(`${formatCliError(error, false)}\n`);
    }
    return true;
  };

  try {
    if (isTTY) rl.prompt();
    for await (const rawLine of rl) {
      if (closing || interrupted) break;
      const keepGoing = await handleLine(rawLine);
      if (!keepGoing) break;
      if (isTTY && !closing) rl.prompt();
    }
  } finally {
    closing = true;
    process.off("SIGINT", handleSigint);
    rl.off("SIGINT", handleSigint);
    rl.close();
    streamAbort.abort();
    await iterator.return?.(undefined).catch(() => undefined);
    await streamLoop;
  }

  if (interrupted) return EXIT_SIGINT;
  if (streamFailed) return EXIT_ERROR;
  return EXIT_OK;
}

export function registerChatCommands(program: Command, env: NodeJS.ProcessEnv): void {
  program
    .command("chat")
    .description("Start an interactive Router chat session with live streaming output")
    .option("-p, --project <project>", "Project ID (defaults to workspace match or sole project)")
    .action(async (options: { project?: string }) => {
      const explicitProject = parseProjectIdFlag(options.project);
      const { client } = await connectLocalEngine(env);
      const projectId = await resolveProjectId(client, explicitProject);
      const exitCode = await runChatSession({ client, projectId });
      if (exitCode !== EXIT_OK) {
        throw new CliExitError(exitCode, "", { printed: true });
      }
    });
}
