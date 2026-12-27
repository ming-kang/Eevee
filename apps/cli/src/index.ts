#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ENGINE_VERSION } from "@eevee/engine/runtime";
import { Command, CommanderError, Option } from "commander";
import {
  DEFAULT_PORT,
  parseLineCount,
  parsePort,
  resolveDefaultPort,
  withDefaultCommand,
} from "./args.ts";

const PORT_HELP = `Port to listen on (default: $EEVEE_PORT or ${DEFAULT_PORT})`;

export function createProgram(
  env: NodeJS.ProcessEnv = process.env,
  entry: string = fileURLToPath(import.meta.url),
): Command {
  const program = new Command()
    .name("ev")
    .description("Run and manage Eevee")
    .version(ENGINE_VERSION, "-v, --version", "Show the version")
    .helpOption("-h, --help", "Show help")
    .helpCommand("help [command]", "Show help for a command")
    .exitOverride()
    .addHelpText(
      "after",
      `
Environment:
  EEVEE_HOME  Data directory (default: ~/.eevee)
  EEVEE_PORT  Default port (default: ${DEFAULT_PORT})
  EEVEE_NO_AUTO_UPDATE  Set to 1 to disable background application updates
  PI_OFFLINE  Set to 1 to disable automatic model and application updates`,
    );

  program
    .command("start")
    .description("Start Eevee and open it in your browser (default)")
    .option("-f, --foreground", "Run in the foreground")
    .option("-p, --port <port>", PORT_HELP, parsePort)
    .option("--no-open", "Do not open your browser")
    .action(
      async ({
        foreground,
        port,
        open,
      }: {
        foreground?: boolean;
        port?: number;
        open: boolean;
      }) => {
        const lifecycle = await import("./lifecycle.ts");
        lifecycle.warnUnsupportedNode();
        const targetPort = port ?? resolveDefaultPort(env);
        if (foreground) {
          await lifecycle.runForegroundEngine(env, targetPort, { open, entry });
        } else {
          await lifecycle.startEngine(entry, env, targetPort, { open });
        }
      },
    );

  program
    .command("stop")
    .description("Stop Eevee")
    .action(async () => {
      const { stopEngine } = await import("./lifecycle.ts");
      await stopEngine(env);
    });

  program
    .command("restart")
    .description("Restart Eevee")
    .option("-p, --port <port>", "Port to listen on (default: the current port)", parsePort)
    .option("--open", "Open Eevee in your browser")
    .action(async ({ port, open }: { port?: number; open?: boolean }) => {
      const { restartEngine } = await import("./lifecycle.ts");
      await restartEngine(entry, env, {
        ...(port !== undefined ? { port } : {}),
        open: open === true,
      });
    });

  program
    .command("open")
    .description("Open Eevee in your browser, starting it if needed")
    .option("-p, --port <port>", PORT_HELP, parsePort)
    .action(async ({ port }: { port?: number }) => {
      const { openEngine } = await import("./lifecycle.ts");
      await openEngine(entry, env, port !== undefined ? { port } : {});
    });

  program
    .command("status")
    .description("Show the current status")
    .option("--json", "Output as JSON")
    .action(async ({ json }: { json?: boolean }) => {
      const { printEngineStatus } = await import("./lifecycle.ts");
      await printEngineStatus(env, { json: json === true });
    });

  program
    .command("logs")
    .description("Show the log")
    .option("-f, --follow", "Keep showing new lines")
    .option("-n, --lines <n>", "Number of lines to show", parseLineCount, 50)
    .option("--raw", "Print lines without formatting")
    .action(async ({ follow, lines, raw }: { follow?: boolean; lines: number; raw?: boolean }) => {
      const { showLogs } = await import("./logs.ts");
      await showLogs(env, { follow: follow === true, lines, raw: raw === true });
    });

  program
    .command("doctor")
    .description("Diagnose local setup issues")
    .option("--json", "Output as JSON")
    .action(async ({ json }: { json?: boolean }) => {
      const { printDoctor } = await import("./doctor.ts");
      await printDoctor(env, { json: json === true });
    });

  program
    .command("update")
    .description("Install an update for the next start without interrupting the Engine")
    .option("--check", "Check for updates without installing")
    .option("--allow-breaking", "Confirm an update that may require a fresh data directory")
    .addOption(new Option("--automatic").hideHelp())
    .action(async (options: import("./update.ts").UpdateOptions) => {
      const { update } = await import("./update.ts");
      await update(options);
    });

  return program;
}

export async function runCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  entry?: string,
): Promise<void> {
  try {
    await createProgram(env, entry).parseAsync(withDefaultCommand(args), { from: "user" });
  } catch (error) {
    if (error instanceof CommanderError) {
      process.exitCode = error.exitCode;
    } else {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await runCli(process.argv.slice(2));
}
