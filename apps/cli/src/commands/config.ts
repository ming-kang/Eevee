import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ConfigBundleSchema, type EngineSettings, parseWithSchema } from "@eevee/protocol";
import type { Command } from "commander";
import {
  addModelSlotOptions,
  addToolSettingsOptions,
  type ModelAndToolFlagOptions,
  parseModelAndToolFlags,
  parseNonNegativeIntFlag,
  parsePositiveIntFlag,
  readJsonInput,
} from "../args.ts";
import { runEngineCommand } from "../command-helpers.ts";
import { formatSettings } from "../format.ts";

function parseRatioFlag(raw: string, flag: string): number {
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < 0.01 || value > 0.85) {
    throw new Error(`${flag} must be a number between 0.01 and 0.85.`);
  }
  return value;
}

export function registerConfigCommands(program: Command, env: NodeJS.ProcessEnv): void {
  const configCommand = program
    .command("config")
    .description("Manage global Engine settings and config bundles");

  configCommand
    .command("get")
    .description("Show global Engine settings")
    .option("--json", "Output JSON")
    .action((options: { json?: boolean }) =>
      runEngineCommand(env, options, (client) => client.getSettings(), formatSettings),
    );

  const configSetCommand = configCommand
    .command("set")
    .description("Update global Engine settings")
    .option("--max-active-workers <n>", "Max concurrent active Workers per project")
    .option("--background-after-ms <n>", "Auto-background foreground commands after ms")
    .option("--router-context-tokens <n>", "Target Router context token budget")
    .option("--router-keep-recent-ratio <r>", "Router recent messages share (0.01..0.85)")
    .option("--router-memory-view-ratio <r>", "Router forest memory view share (0.01..0.85)")
    .option("--worker-context-tokens <n>", "Target Worker context token budget")
    .option("--worker-keep-recent-ratio <r>", "Worker recent messages share (0.01..0.85)")
    .option("--idle-hibernate-ms <n>", "Idle project hibernation timeout in ms (0 disables)");
  addModelSlotOptions(configSetCommand, "Default");
  addToolSettingsOptions(configSetCommand)
    .option("--json", "Output JSON")
    .action(
      async (
        options: ModelAndToolFlagOptions & {
          maxActiveWorkers?: string;
          backgroundAfterMs?: string;
          routerContextTokens?: string;
          routerKeepRecentRatio?: string;
          routerMemoryViewRatio?: string;
          workerContextTokens?: string;
          workerKeepRecentRatio?: string;
          idleHibernateMs?: string;
          json?: boolean;
        },
      ) => {
        const { models, tools } = parseModelAndToolFlags(options);

        const patch: EngineSettings = {
          ...(options.maxActiveWorkers === undefined
            ? {}
            : {
                maxActiveWorkers: parseNonNegativeIntFlag(
                  options.maxActiveWorkers,
                  "--max-active-workers",
                ),
              }),
          ...(options.backgroundAfterMs === undefined
            ? {}
            : {
                backgroundAfterMs: parseNonNegativeIntFlag(
                  options.backgroundAfterMs,
                  "--background-after-ms",
                ),
              }),
          ...(options.routerContextTokens === undefined
            ? {}
            : {
                routerContextTokens: parsePositiveIntFlag(
                  options.routerContextTokens,
                  "--router-context-tokens",
                ),
              }),
          ...(options.routerKeepRecentRatio === undefined
            ? {}
            : {
                routerKeepRecentRatio: parseRatioFlag(
                  options.routerKeepRecentRatio,
                  "--router-keep-recent-ratio",
                ),
              }),
          ...(options.routerMemoryViewRatio === undefined
            ? {}
            : {
                routerMemoryViewRatio: parseRatioFlag(
                  options.routerMemoryViewRatio,
                  "--router-memory-view-ratio",
                ),
              }),
          ...(options.workerContextTokens === undefined
            ? {}
            : {
                workerContextTokens: parsePositiveIntFlag(
                  options.workerContextTokens,
                  "--worker-context-tokens",
                ),
              }),
          ...(options.workerKeepRecentRatio === undefined
            ? {}
            : {
                workerKeepRecentRatio: parseRatioFlag(
                  options.workerKeepRecentRatio,
                  "--worker-keep-recent-ratio",
                ),
              }),
          ...(options.idleHibernateMs === undefined
            ? {}
            : {
                idleHibernateMs: parseNonNegativeIntFlag(
                  options.idleHibernateMs,
                  "--idle-hibernate-ms",
                ),
              }),
          ...(models === undefined ? {} : { models }),
          ...(tools === undefined ? {} : { tools }),
        };

        if (Object.keys(patch).length === 0) {
          throw new Error("Specify at least one setting option to update.");
        }

        await runEngineCommand(
          env,
          options,
          (client) => client.patchSettings(patch),
          formatSettings,
        );
      },
    );

  configCommand
    .command("export")
    .description("Export Engine settings, profiles, MCP servers, and models.json")
    .option("--file <path>", "Write exported config bundle to a file")
    .option("--json", "Output JSON")
    .action((options: { file?: string; json?: boolean }) =>
      runEngineCommand(
        env,
        options,
        async (client) => {
          const bundle = await client.exportConfig();
          if (options.file !== undefined) {
            await writeFile(resolve(options.file), `${JSON.stringify(bundle, null, 2)}\n`, "utf8");
          }
          return bundle;
        },
        (bundle) =>
          options.file !== undefined
            ? `Exported configuration to ${resolve(options.file)}`
            : JSON.stringify(bundle, null, 2),
      ),
    );

  configCommand
    .command("import")
    .description("Import an exported config bundle from a JSON file or stdin")
    .option("--file <path>", "Path to exported config bundle JSON file")
    .option("--json", "Output JSON")
    .action(async (options: { file?: string; json?: boolean }) => {
      const parsed = await readJsonInput(options.file);
      const bundle = parseWithSchema(ConfigBundleSchema, parsed, "ConfigBundle");
      await runEngineCommand(
        env,
        options,
        (client) => client.importConfig(bundle),
        () => "Imported configuration bundle.",
      );
    });
}
