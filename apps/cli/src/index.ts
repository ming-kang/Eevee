#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ENGINE_VERSION } from "@eevee/engine/runtime";
import { Command, CommanderError } from "commander";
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
    .description("Launch and manage the local Eevee Engine")
    .version(ENGINE_VERSION, "-v, --version", "Show the version")
    .helpOption("-h, --help", "Show help")
    .helpCommand("help [command]", "Show help for a command")
    .exitOverride()
    .addHelpText(
      "after",
      `
Running ev with no command is the same as ev start.

Environment:
  EEVEE_HOME  Data directory (default: ~/.eevee)
  EEVEE_PORT  Default port (default: ${DEFAULT_PORT})`,
    );

  program
    .command("start")
    .description("Start Eevee in the background and open the Web UI (default)")
    .option("-f, --foreground", "Run in the foreground")
    .option("-p, --port <port>", PORT_HELP, parsePort)
    .option("--no-open", "Do not open the Web UI in a browser")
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
          await lifecycle.runForegroundEngine(env, targetPort, { open });
        } else {
          await lifecycle.startEngine(entry, env, targetPort, { open });
        }
      },
    );

  program
    .command("stop")
    .description("Stop the local Engine")
    .action(async () => {
      const { stopEngine } = await import("./lifecycle.ts");
      await stopEngine(env);
    });

  program
    .command("restart")
    .description("Restart the local Engine on its current port")
    .option("-p, --port <port>", "Port to listen on instead", parsePort)
    .option("--open", "Open the Web UI in a browser after restarting", false)
    .action(async ({ port, open }: { port?: number; open?: boolean }) => {
      const { restartEngine } = await import("./lifecycle.ts");
      await restartEngine(entry, env, {
        ...(port !== undefined ? { port } : {}),
        open: open === true,
      });
    });

  program
    .command("open")
    .description("Open the Eevee Web UI (starting the Engine if stopped)")
    .option("-p, --port <port>", PORT_HELP, parsePort)
    .action(async ({ port }: { port?: number }) => {
      const { openEngine } = await import("./lifecycle.ts");
      await openEngine(entry, env, port !== undefined ? { port } : {});
    });

  program
    .command("status")
    .description("Show the local Engine status")
    .option("--json", "Output status as JSON")
    .action(async ({ json }: { json?: boolean }) => {
      const { printEngineStatus } = await import("./lifecycle.ts");
      await printEngineStatus(env, { json: json === true });
    });

  program
    .command("logs")
    .description("Show the local Engine daemon log")
    .option("-f, --follow", "Follow appended log output")
    .option("-n, --lines <n>", "Number of lines to show", parseLineCount, 50)
    .option("--raw", "Print log lines as written, without formatting")
    .action(async ({ follow, lines, raw }: { follow?: boolean; lines: number; raw?: boolean }) => {
      const { showLogs } = await import("./logs.ts");
      await showLogs(env, { follow: follow === true, lines, raw: raw === true });
    });

  program
    .command("doctor")
    .description("Run diagnostics on the local Eevee environment")
    .option("--json", "Output diagnostics as JSON")
    .action(async ({ json }: { json?: boolean }) => {
      const { printDoctor } = await import("./doctor.ts");
      await printDoctor(env, { json: json === true });
    });

  program
    .command("update")
    .description("Update Eevee or rebuild a source checkout")
    .option("--check", "Check for updates without installing")
    .option("--npm", "Check or update via npm instead of the local Git checkout")
    .action(async ({ check, npm }: { check?: boolean; npm?: boolean }) => {
      const { update } = await import("./update.ts");
      await update({
        check: check === true,
        npm: npm === true,
        entry,
        env,
      });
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
