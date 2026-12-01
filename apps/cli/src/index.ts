#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ENGINE_VERSION } from "@eevee/engine";
import { Command } from "commander";
import { CliExitError, EXIT_ERROR, formatCliError } from "./command-helpers.ts";
import { registerAuthCommands } from "./commands/auth.ts";
import { registerChatCommands } from "./commands/chat.ts";
import { registerConfigCommands } from "./commands/config.ts";
import { registerDaemonCommands } from "./commands/daemon.ts";
import { registerDoctorCommands } from "./commands/doctor.ts";
import { registerInboxCommands } from "./commands/inbox.ts";
import { registerLogsCommands } from "./commands/logs.ts";
import { registerMcpCommands } from "./commands/mcp.ts";
import { registerModelsCommands } from "./commands/models.ts";
import { registerProjectCommands } from "./commands/project.ts";
import { registerProviderCommands } from "./commands/provider.ts";
import { registerSendAndStateCommands } from "./commands/send.ts";
import { registerSetupCommands } from "./commands/setup.ts";
import { registerSkillsCommands } from "./commands/skills.ts";
import { registerTaskCommands } from "./commands/task.ts";
import { registerTicketCommands } from "./commands/ticket.ts";

export {
  CliExitError,
  EXIT_CANCELLED,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_SIGINT,
  formatApiError,
  formatCliError,
  resolveProjectId,
} from "./command-helpers.ts";

export function createProgram(env: NodeJS.ProcessEnv = process.env): Command {
  const program = new Command();
  program.name("ev").description("Eevee proactive agent CLI").version(ENGINE_VERSION);

  registerDaemonCommands(program, env, fileURLToPath(import.meta.url));
  registerSetupCommands(program, env);
  registerDoctorCommands(program, env);
  registerChatCommands(program, env);
  registerSendAndStateCommands(program, env);
  registerTicketCommands(program, env);
  registerInboxCommands(program, env);
  registerLogsCommands(program, env);
  registerTaskCommands(program, env);
  registerProjectCommands(program, env);
  registerAuthCommands(program, env);
  registerProviderCommands(program, env);
  registerModelsCommands(program, env);
  registerSkillsCommands(program, env);
  registerMcpCommands(program, env);
  registerConfigCommands(program, env);

  return program;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const jsonMode = process.argv.includes("--json");
  try {
    await createProgram().parseAsync(process.argv);
  } catch (error) {
    if (error instanceof CliExitError) {
      if (!error.printed && error.message.length > 0) {
        console.error(formatCliError(error, jsonMode));
      }
      process.exitCode = error.exitCode;
    } else {
      console.error(formatCliError(error, jsonMode));
      process.exitCode = EXIT_ERROR;
    }
  }
}
