#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ENGINE_VERSION } from "@eevee/engine/runtime";
import { Command } from "commander";

function validatePort(port: string): number {
  const parsedPort = Number(port);
  if (!/^\d+$/.test(port) || !Number.isInteger(parsedPort) || parsedPort > 65535) {
    throw new Error("Port must be an integer between 0 and 65535");
  }
  return parsedPort;
}

export function createProgram(
  env: NodeJS.ProcessEnv = process.env,
  entry: string = fileURLToPath(import.meta.url),
): Command {
  const program = new Command();
  program
    .name("ev")
    .description("Launch and manage the local Eevee Engine")
    .version(ENGINE_VERSION);

  program
    .command("start", { isDefault: true })
    .description("Start Eevee and open the Web UI")
    .option("-f, --foreground", "Run in the foreground")
    .option("-p, --port <port>", "Port to listen on", env.EEVEE_PORT ?? "13300")
    .option("--no-open", "Do not open the Web UI in a browser")
    .action(
      async ({ foreground, port, open }: { foreground?: boolean; port: string; open: boolean }) => {
        const parsedPort = validatePort(port);
        const lifecycle = await import("./lifecycle.ts");
        lifecycle.warnUnsupportedNode();
        if (foreground) {
          await lifecycle.runForegroundEngine(env, parsedPort, { open });
        } else {
          await lifecycle.startEngine(entry, env, parsedPort, { open });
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
    .description("Restart the local Engine")
    .option("-p, --port <port>", "Port to listen on")
    .option("--open", "Open the Web UI in a browser after restarting", false)
    .action(async ({ port, open }: { port?: string; open?: boolean }) => {
      const parsedPort = port !== undefined ? validatePort(port) : undefined;
      const { restartEngine } = await import("./lifecycle.ts");
      await restartEngine(entry, env, {
        ...(parsedPort !== undefined ? { port: parsedPort } : {}),
        open: open === true,
      });
    });

  program
    .command("open")
    .description("Open the Eevee Web UI (starting the Engine if stopped)")
    .option("-p, --port <port>", "Port to listen on if starting the Engine")
    .action(async ({ port }: { port?: string }) => {
      const parsedPort = port !== undefined ? validatePort(port) : undefined;
      const { openEngine } = await import("./lifecycle.ts");
      await openEngine(entry, env, {
        ...(parsedPort !== undefined ? { port: parsedPort } : {}),
      });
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
    .option("-n, --lines <n>", "Number of lines to show", "50")
    .action(async ({ follow, lines }: { follow?: boolean; lines: string }) => {
      const { parseLineCount, showLogs } = await import("./logs.ts");
      await showLogs(env, {
        follow: follow === true,
        lines: parseLineCount(lines),
      });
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

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    await createProgram().parseAsync(process.argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
