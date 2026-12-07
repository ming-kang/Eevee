#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ENGINE_VERSION } from "@eevee/engine";
import { Command } from "commander";
import {
  getEngineStatus,
  runForegroundEngine,
  showCrashNotices,
  startEngine,
  stopEngine,
} from "./lifecycle.ts";
import { update } from "./update.ts";

export function createProgram(env: NodeJS.ProcessEnv = process.env): Command {
  const program = new Command();
  const entry = fileURLToPath(import.meta.url);
  program.name("ev").description("Launch the local Eevee assistant").version(ENGINE_VERSION);

  program
    .command("start", { isDefault: true })
    .description("Start Eevee and open the Web UI")
    .option("--foreground", "Run in the foreground")
    .option("--port <port>", "Port to listen on", env.EEVEE_PORT ?? "4173")
    .option("--no-open", "Do not open the Web UI in a browser")
    .action(
      async ({ foreground, port, open }: { foreground?: boolean; port: string; open: boolean }) => {
        const parsedPort = Number(port);
        if (!/^\d+$/.test(port) || !Number.isInteger(parsedPort) || parsedPort > 65535) {
          throw new Error("Port must be an integer between 0 and 65535");
        }
        if (foreground) {
          await runForegroundEngine(env, parsedPort, { open });
        } else {
          await startEngine(entry, env, parsedPort, { open });
        }
      },
    );

  program
    .command("stop")
    .description("Stop the local Engine")
    .action(() => stopEngine(env));
  program
    .command("status")
    .description("Show the local Engine status")
    .action(async () => {
      const state = await getEngineStatus(env);
      showCrashNotices(env);
      console.log(
        state ? `Eevee is running at ${state.url} (pid ${state.pid})` : "Eevee is stopped",
      );
    });
  program.command("update").description("Update and rebuild a source checkout").action(update);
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
