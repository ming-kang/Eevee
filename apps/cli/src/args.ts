import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  CodemodeModeSchema,
  type InboxId,
  InboxIdSchema,
  type ModelChoice,
  type ModelSlotsOverride,
  ProjectIdSchema,
  parseWithSchema,
  TASK_FILTER_MAX_CONTEXT_LINES,
  type TaskReadMode,
  TaskReadModeSchema,
  type TicketId,
  TicketIdSchema,
  type TicketTodoOp,
  TicketTodoStatusSchema,
  TodoIdSchema,
  type ToolsSettings,
  validateTaskReadOptions,
} from "@eevee/protocol";
import type { Command } from "commander";

function parseBoundedInt(
  raw: string,
  flagName: string,
  options: {
    readonly pattern: RegExp;
    readonly min: number;
    readonly max?: number;
    readonly expected: string;
  },
): number {
  const errorMessage = `Invalid ${flagName} "${raw}": expected ${options.expected}`;
  if (!options.pattern.test(raw)) {
    throw new Error(errorMessage);
  }
  const value = Number(raw);
  if (
    !Number.isSafeInteger(value) ||
    value < options.min ||
    (options.max !== undefined && value > options.max)
  ) {
    throw new Error(errorMessage);
  }
  return value;
}

export function parsePort(raw: string): number {
  return parseBoundedInt(raw, "port", {
    pattern: /^[0-9]+$/,
    min: 0,
    max: 65535,
    expected: "integer 0..65535",
  });
}

export function parsePositiveIntFlag(raw: string, flagName: string): number {
  return parseBoundedInt(raw, flagName, {
    pattern: /^[1-9][0-9]*$/,
    min: 1,
    expected: "positive integer",
  });
}

export function parseNonNegativeIntFlag(raw: string, flagName: string): number {
  return parseBoundedInt(raw, flagName, {
    pattern: /^(?:0|[1-9][0-9]*)$/,
    min: 0,
    expected: "non-negative integer",
  });
}

export function parseIntRangeFlag(raw: string, flagName: string, min: number, max: number): number {
  return parseBoundedInt(raw, flagName, {
    pattern: /^-?[0-9]+$/,
    min,
    max,
    expected: `integer ${min}..${max}`,
  });
}

export function parseTicketId(raw: string, label = "ticketId"): TicketId {
  return parseWithSchema(TicketIdSchema, raw, label);
}

export function parseInboxId(raw: string, label = "inboxId"): InboxId {
  return parseWithSchema(InboxIdSchema, raw, label);
}

export function parseTodoUpdateFlag(
  spec: string,
): Extract<TicketTodoOp, { readonly op: "update" }> {
  const eq = spec.indexOf("=");
  if (eq <= 0) {
    throw new Error(
      `Invalid --update-todo "${spec}": expected <todoId>=<pending|in_progress|completed>[:<content>]`,
    );
  }
  const id = parseWithSchema(TodoIdSchema, spec.slice(0, eq), "--update-todo");
  const rest = spec.slice(eq + 1);
  if (rest.length === 0) {
    throw new Error(
      `Invalid --update-todo "${spec}": expected <todoId>=<pending|in_progress|completed>[:<content>]`,
    );
  }
  const colon = rest.indexOf(":");
  if (colon < 0) {
    const status = parseWithSchema(TicketTodoStatusSchema, rest, "--update-todo");
    return { op: "update", id, status };
  }
  const rawStatus = rest.slice(0, colon);
  const content = rest.slice(colon + 1);
  if (content.trim().length === 0) {
    throw new Error(`Invalid --update-todo "${spec}": todo content after ":" must not be empty`);
  }
  if (rawStatus.length === 0) {
    return { op: "update", id, content };
  }
  const status = parseWithSchema(TicketTodoStatusSchema, rawStatus, "--update-todo");
  return { op: "update", id, status, content };
}

export function parseTaskReadCommonOptions(options: {
  readonly mode?: string;
  readonly bytes?: string;
  readonly sinceBytes?: string;
  readonly endByte?: string;
  readonly filter?: string;
  readonly context?: string;
}): {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly endByte?: number;
  readonly filter?: string;
  readonly contextLines?: number;
} {
  const mode =
    options.mode === undefined
      ? undefined
      : parseWithSchema(TaskReadModeSchema, options.mode, "--mode");
  const bytes =
    options.bytes === undefined ? undefined : parsePositiveIntFlag(options.bytes, "--bytes");
  const sinceBytes =
    options.sinceBytes === undefined
      ? undefined
      : parseNonNegativeIntFlag(options.sinceBytes, "--since-bytes");
  const endByte =
    options.endByte === undefined
      ? undefined
      : parseNonNegativeIntFlag(options.endByte, "--end-byte");
  const contextLines =
    options.context === undefined
      ? undefined
      : parseIntRangeFlag(options.context, "--context", 0, TASK_FILTER_MAX_CONTEXT_LINES);

  validateTaskFilterOptions({
    ...(options.filter === undefined ? {} : { filter: options.filter }),
    ...(contextLines === undefined ? {} : { contextLines }),
  });

  return {
    ...(mode === undefined ? {} : { mode }),
    ...(bytes === undefined ? {} : { bytes }),
    ...(sinceBytes === undefined ? {} : { sinceBytes }),
    ...(endByte === undefined ? {} : { endByte }),
    ...(options.filter === undefined ? {} : { filter: options.filter }),
    ...(contextLines === undefined ? {} : { contextLines }),
  };
}

export function parseNonEmpty(raw: string, label: string): string {
  if (raw.trim().length === 0) {
    throw new Error(`Invalid ${label}: must not be empty`);
  }
  return raw;
}

export function parseNonEmptyTaskId(raw: string): string {
  return parseNonEmpty(raw, "taskId");
}

export function parseProjectIdFlag(
  raw: string | undefined,
  flagName = "--project",
): string | undefined {
  if (raw === undefined) return undefined;
  return parseWithSchema(ProjectIdSchema, raw, flagName);
}

export function parseModelFlag(spec: string, flagName: string): ModelChoice {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) {
    throw new Error(`Invalid ${flagName} "${spec}": expected <provider>/<modelId>`);
  }
  return {
    provider: spec.slice(0, slash),
    modelId: spec.slice(slash + 1),
  };
}

export type ModelSlotFlagOptions = {
  readonly routerModel?: string;
  readonly workerModel?: string;
  readonly dreamerModel?: string;
};

export type ToolSettingsFlagOptions = {
  readonly routerTools?: string | readonly string[];
  readonly workerTools?: string | readonly string[];
  readonly codemodeMode?: string;
  readonly codemodeInlineBudget?: string;
};

export type ModelAndToolFlagOptions = ModelSlotFlagOptions & ToolSettingsFlagOptions;

export function parseModelSlotFlags(options: ModelSlotFlagOptions): ModelSlotsOverride {
  return {
    ...(options.routerModel === undefined
      ? {}
      : { router: parseModelFlag(options.routerModel, "--router-model") }),
    ...(options.workerModel === undefined
      ? {}
      : { worker: parseModelFlag(options.workerModel, "--worker-model") }),
    ...(options.dreamerModel === undefined
      ? {}
      : { dreamer: parseModelFlag(options.dreamerModel, "--dreamer-model") }),
  };
}

export function hasModelSlots(models: ModelSlotsOverride): boolean {
  return models.router !== undefined || models.worker !== undefined || models.dreamer !== undefined;
}

export function collectRepeatedFlag(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function invalidToolOverrideToken(flagName: string, token: string): Error {
  return new Error(
    `Invalid ${flagName} token "${token}": expected +name, -name, or name=true|false|on|off|1|0`,
  );
}

export function parseToolOverridesFlag(
  raw: string | readonly string[] | undefined,
  flagName: string,
): Record<string, boolean> | undefined {
  if (raw === undefined) return undefined;
  const specs = typeof raw === "string" ? [raw] : raw;
  if (specs.length === 0) return undefined;

  const record: Record<string, boolean> = {};
  for (const spec of specs) {
    for (const part of spec.split(",")) {
      const token = part.trim();
      const prefix = token[0];
      if (prefix === "+" || prefix === "-") {
        const name = token.slice(1);
        if (name.length === 0) {
          throw new Error(`Invalid ${flagName} token "${token}": tool name must not be empty`);
        }
        if (name.includes("=") || /\s/.test(name)) {
          throw invalidToolOverrideToken(flagName, token);
        }
        record[name] = prefix === "+";
        continue;
      }

      const equals = token.indexOf("=");
      if (equals < 0) throw invalidToolOverrideToken(flagName, token);
      const name = token.slice(0, equals);
      if (name.length === 0) {
        throw new Error(`Invalid ${flagName} token "${token}": tool name must not be empty`);
      }
      if (/\s/.test(name)) throw invalidToolOverrideToken(flagName, token);

      const value = token.slice(equals + 1);
      if (value === "true" || value === "on" || value === "1") {
        record[name] = true;
      } else if (value === "false" || value === "off" || value === "0") {
        record[name] = false;
      } else {
        throw invalidToolOverrideToken(flagName, token);
      }
    }
  }
  return record;
}

export function parseToolsSettingsFlags(
  options: ToolSettingsFlagOptions,
): ToolsSettings | undefined {
  const router = parseToolOverridesFlag(options.routerTools, "--router-tools");
  const worker = parseToolOverridesFlag(options.workerTools, "--worker-tools");
  const mode =
    options.codemodeMode === undefined
      ? undefined
      : parseWithSchema(CodemodeModeSchema, options.codemodeMode, "--codemode-mode");
  const inlineBudget =
    options.codemodeInlineBudget === undefined
      ? undefined
      : parseNonNegativeIntFlag(options.codemodeInlineBudget, "--codemode-inline-budget");
  const codemode =
    mode === undefined && inlineBudget === undefined
      ? undefined
      : {
          ...(mode === undefined ? {} : { mode }),
          ...(inlineBudget === undefined ? {} : { inlineBudget }),
        };

  if (router === undefined && worker === undefined && codemode === undefined) return undefined;
  return {
    ...(router === undefined ? {} : { router }),
    ...(worker === undefined ? {} : { worker }),
    ...(codemode === undefined ? {} : { codemode }),
  };
}

export function parseModelAndToolFlags(options: ModelAndToolFlagOptions): {
  readonly models?: ModelSlotsOverride;
  readonly tools?: ToolsSettings;
} {
  const models = parseModelSlotFlags(options);
  const tools = parseToolsSettingsFlags(options);
  return {
    ...(hasModelSlots(models) ? { models } : {}),
    ...(tools === undefined ? {} : { tools }),
  };
}

export function validateTaskFilterOptions(options: {
  readonly filter?: string;
  readonly contextLines?: number;
}): ((line: string) => boolean) | undefined {
  if (options.filter === "") {
    throw new Error("Invalid --filter: must not be empty");
  }
  try {
    return validateTaskReadOptions(options);
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === "contextLines requires filter") {
        throw new Error("--context requires --filter");
      }
      if (error.message.startsWith("Invalid contextLines:")) {
        throw new Error(
          `Invalid --context "${options.contextLines}": expected integer 0..${TASK_FILTER_MAX_CONTEXT_LINES}`,
        );
      }
    }
    throw error;
  }
}

export function installSignalAbort(controller: AbortController): () => void {
  const onSignal = () => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error("Provide --file <path> or pipe input via stdin.");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readTextInput(filePath?: string): Promise<string> {
  if (filePath !== undefined) {
    return readFile(resolve(filePath), "utf8");
  }
  return readStdinText();
}

export async function readJsonInput(filePath?: string): Promise<unknown> {
  const raw = await readTextInput(filePath);
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid JSON input: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function parseKeyValueFlags(
  entries: readonly string[] | undefined,
  flagName: string,
): Record<string, string> | undefined {
  if (entries === undefined || entries.length === 0) return undefined;
  const record: Record<string, string> = {};
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq <= 0) {
      throw new Error(`Invalid ${flagName} "${entry}": expected KEY=VALUE`);
    }
    record[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return record;
}

export function addModelSlotOptions(command: Command, prefix = "Default"): Command {
  return command
    .option("--router-model <provider/modelId>", `${prefix} Router model`)
    .option("--worker-model <provider/modelId>", `${prefix} Worker model`)
    .option("--dreamer-model <provider/modelId>", `${prefix} Dreamer model`);
}

export function addToolSettingsOptions(command: Command): Command {
  return command
    .option("--router-tools <specs>", "Toggle Router tools, e.g. -ls,+grep", collectRepeatedFlag)
    .option(
      "--worker-tools <specs>",
      "Toggle Worker tools, e.g. -bash,+powershell,+grep",
      collectRepeatedFlag,
    )
    .option("--codemode-mode <mode>", "Codemode mode: off, on, or only")
    .option(
      "--codemode-inline-budget <n>",
      "Estimated token budget for inline codemode declarations",
    );
}

export function addTaskReadOptions(
  command: Command,
  options?: { readonly includeEndByte?: boolean },
): Command {
  command
    .option("--mode <mode>", "Read mode: head or tail")
    .option("--bytes <n>", "Max bytes to read")
    .option("--since-bytes <n>", "Read output starting from byte offset");
  if (options?.includeEndByte) {
    command.option("--end-byte <n>", "Read output ending at byte offset");
  }
  return command
    .option("--filter <pattern>", "Filter matching lines (substring or /regex/flags)")
    .option("--context <0..5>", "Context lines (0..5) around --filter matches");
}
