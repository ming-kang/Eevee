import type { Context } from "@earendil-works/chord/context";
import {
  defineTool,
  type TaskId,
  type TaskRecord,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  type BashExecution,
  type BashToolOptions,
  createBashTool,
  createPowerShellTool,
  type PowerShellToolOptions,
} from "@earendil-works/pi-durable/tools";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { BackgroundTaskId, type ShellToolDetails, type TaskShell } from "@eevee/protocol";
import { getToolPromptMeta, withToolPromptMeta } from "../../context/tool-meta.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../shared/truncate.ts";
import {
  type BackgroundShellCheckpoint,
  type BackgroundShellInput,
  backgroundTaskRecordFromTask,
  type ShellResult,
} from "./docs.ts";
import { readTaskOutput } from "./output.ts";
import { type BackgroundShellTask, ShellDone, type ShellSlotCoordinator } from "./shell-task.ts";

export const DEFAULT_BACKGROUND_AFTER_MS = 30_000;
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;

type ShellArgs = {
  readonly command: string;
  readonly timeout?: number;
  readonly background?: boolean;
};

type ShellMeta = {
  readonly shell: TaskShell;
  readonly command: string;
  readonly cwd?: string;
  readonly timeout?: number;
};

export type BackgroundShellToolDeps = {
  readonly shell: TaskShell;
  readonly baseOptions?: BashToolOptions | PowerShellToolOptions;
  readonly extraEnv?: () => Record<string, string> | undefined;
  readonly backgroundAfterMs: () => number | undefined;
  readonly backgroundShellTask: BackgroundShellTask;
  readonly slots: ShellSlotCoordinator;
};

function timeoutMessage(timeout: number | undefined): string | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    return "Invalid timeout: must be a finite number of seconds";
  }
  if (timeout > MAX_TIMEOUT_SECONDS) {
    return `Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`;
  }
  return undefined;
}

function errorText(text: string, code: string): ToolExecutionResult {
  return {
    output: [{ type: "text", text }],
    isError: true,
    diagnostics: [{ severity: "error", code, message: text }],
  };
}

function baseShellDetails(meta: ShellMeta): ShellToolDetails {
  return {
    kind: "shell",
    shell: meta.shell,
    command: meta.command,
    ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
  };
}

function backgroundStartedResult(
  meta: ShellMeta,
  taskId: BackgroundTaskId,
  output: string,
  truncated: boolean,
  text: string,
  status: "running" | "queued" = "running",
): ToolExecutionResult {
  const details: ShellToolDetails = {
    ...baseShellDetails(meta),
    backgrounded: true,
    taskId,
    ...(truncated ? { truncated: true } : {}),
  };
  return {
    output: [{ type: "text", text }],
    structuredOutput: {
      output,
      truncated,
      taskId,
      status,
    },
    details,
  };
}

function launchStatusOf(task: {
  readonly state: { readonly status: string; readonly checkpoint?: unknown };
}): "running" | "queued" {
  if (task.state.status === "sleeping") {
    const checkpoint = task.state.checkpoint as BackgroundShellCheckpoint | undefined;
    return checkpoint?.phase === "queued" ? "queued" : "running";
  }
  if (task.state.status === "running") {
    const checkpoint = task.state.checkpoint as BackgroundShellCheckpoint | undefined;
    if (checkpoint?.phase === "queued") return "queued";
  }
  return "running";
}

async function waitForLaunchStatus(
  api: ToolExecutionApi,
  durableId: TaskId,
  context: Context,
): Promise<"running" | "queued"> {
  const deadline = api.now() + 2_000;
  for (;;) {
    const task = await api.getTask(durableId, context);
    if (task === undefined) return "running";
    if (task.state.status === "terminal" || task.state.status === "completing") return "running";
    const status = task.state.status;
    if (status === "sleeping") return launchStatusOf(task);
    if (status === "running") {
      const checkpoint = (task.state as { readonly checkpoint?: { readonly phase?: string } })
        .checkpoint;
      if (checkpoint?.phase === "run") return "running";
      if (checkpoint?.phase === "queued" && api.now() >= deadline) return "queued";
    }
    if (api.now() >= deadline) return launchStatusOf(task);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

type OutcomeTask = TaskRecord<BackgroundShellInput, BackgroundShellCheckpoint, ShellResult>;

async function finishedResultFromTask(
  task: OutcomeTask,
  meta: ShellMeta,
  maxBytes: number,
): Promise<ToolExecutionResult> {
  const record = backgroundTaskRecordFromTask(task);
  const slice =
    record.logPath === undefined
      ? { text: "", truncated: false }
      : await readTaskOutput(record, { mode: "tail", bytes: maxBytes }).catch(() => ({
          text: "",
          truncated: false,
        }));
  const outputText = slice.text;
  const output = outputText === "" ? [] : [{ type: "text" as const, text: outputText }];
  const structuredOutput = {
    output: outputText,
    truncated: slice.truncated,
    ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
  };
  const details: ShellToolDetails = {
    ...baseShellDetails(meta),
    ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
    ...(record.status === "timed_out" ? { timedOut: true } : {}),
    ...(record.status === "cancelled" ? { aborted: true } : {}),
    ...(slice.truncated ? { truncated: true } : {}),
  };
  if (record.status === "completed") {
    return { output, structuredOutput, details };
  }
  if (record.status === "failed" && record.exitCode !== undefined) {
    return {
      output,
      structuredOutput,
      details,
      isError: true,
      diagnostics: [
        {
          severity: "error",
          code: "exit_code",
          message: `Command exited with code ${record.exitCode}`,
        },
      ],
    };
  }
  if (record.status === "timed_out") {
    const timeoutSeconds = meta.timeout;
    return {
      output,
      structuredOutput,
      details,
      isError: true,
      diagnostics: [
        {
          severity: "error",
          code: "timeout",
          message: `Command timed out after ${timeoutSeconds ?? "?"} seconds`,
        },
      ],
    };
  }
  if (record.status === "cancelled") {
    return {
      output,
      structuredOutput,
      details,
      isError: true,
      diagnostics: [{ severity: "error", code: "aborted", message: "Command aborted" }],
    };
  }
  const message = record.error ?? "Command failed";
  return {
    output,
    structuredOutput,
    details,
    isError: true,
    diagnostics: [
      {
        severity: "error",
        code: record.status === "interrupted" ? "interrupted" : "failed",
        message,
      },
    ],
  };
}

function effectiveOptions(
  options: BashToolOptions | PowerShellToolOptions | undefined,
  extraEnv: () => Record<string, string> | undefined,
): BashToolOptions | PowerShellToolOptions {
  const base = (options ?? {}) as BashToolOptions & PowerShellToolOptions;
  const userPrepare = base.prepare;
  return {
    ...base,
    prepare: async (execution, api, context) => {
      const extra = extraEnv();
      if (extra !== undefined) execution.env = { ...extra, ...execution.env };
      await userPrepare?.(execution, api, context);
    },
  };
}

export function createBackgroundShellTool(deps: BackgroundShellToolDeps): ToolRegistration {
  const { shell } = deps;
  const effective = effectiveOptions(deps.baseOptions, () => deps.extraEnv?.());
  const base: ToolRegistration =
    shell === "bash"
      ? (createBashTool(effective as BashToolOptions) as ToolRegistration)
      : (createPowerShellTool(effective as PowerShellToolOptions) as ToolRegistration);
  const baseOptions = effective as BashToolOptions & PowerShellToolOptions;
  const maxBytes = baseOptions.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxLines = baseOptions.maxLines ?? DEFAULT_MAX_LINES;
  const label = shell === "bash" ? "Bash" : "PowerShell";

  const preparedExecution = async (
    command: string,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<BashExecution> => {
    const env = api.env;
    if (env === undefined) throw new Error("No execution environment is configured");
    const execution: BashExecution = {
      command:
        baseOptions.commandPrefix !== undefined
          ? `${baseOptions.commandPrefix}\n${command}`
          : command,
      cwd: env.cwd,
      env: {},
      inheritEnv: true,
    };
    await baseOptions.prepare?.(execution, api, context);
    return execution;
  };

  const tool = defineTool({
    name: shell,
    description: `Execute a ${label} command in the current working directory. Returns combined stdout and stderr. Optionally provide a timeout in seconds, or background: true to run it as a background task.`,
    replay: "safe",
    parameters: obj(
      {
        command: str({ description: `${label} command to execute` }),
        timeout: opt(num({ description: "Timeout in seconds (optional, no default timeout)" })),
        background: opt(
          bool({
            description:
              "Run in the background immediately and return an exact taskId (e.g. task-138) instead of waiting for the command",
          }),
        ),
      },
      { open: true },
    ),
    structuredOutputSchema: obj(
      {
        output: str({
          description: "Combined stdout and stderr: the retained tail, as the model sees it",
        }),
        truncated: bool({ description: "Whether earlier output was dropped" }),
        fullOutputPath: opt(
          str({ description: "File with the complete output, when it was spilled" }),
        ),
        exitCode: opt(num()),
        taskId: opt(
          str({
            ...BackgroundTaskId.schema,
            description: "Exact background task ID, when moved to background",
          }),
        ),
        status: opt(str()),
      },
      { open: true },
    ),
    outputLimits: { maxLines, maxBytes, retain: "tail" },
    execute: async (
      args: ShellArgs,
      api: ToolExecutionApi,
      context: Context,
    ): Promise<ToolExecutionResult | ToolPark> => {
      const invalid = timeoutMessage(args.timeout);
      if (invalid !== undefined) return errorText(invalid, "invalid_timeout");
      const env = api.env;
      if (env === undefined) {
        return errorText(
          "This tool needs a workspace environment, which this conversation does not have.",
          "no_env",
        );
      }
      const afterMs = deps.backgroundAfterMs();
      if (args.background !== true && afterMs === undefined) {
        return (await base.execute(
          { command: args.command, timeout: args.timeout },
          api,
          context,
        )) as ToolExecutionResult;
      }

      const meta: ShellMeta = {
        shell,
        command: args.command,
        ...(env.cwd === undefined ? {} : { cwd: env.cwd }),
        ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
      };
      const execution = await preparedExecution(args.command, api, context);
      const input: BackgroundShellInput = {
        command: execution.command,
        shell,
        cwd: execution.cwd,
        ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
        ...(Object.keys(execution.env).length === 0 ? {} : { env: execution.env }),
        inheritEnv: execution.inheritEnv,
        ...(args.background === true
          ? {}
          : { notifyToolTaskId: api.taskId as number, notifyKey: "done" }),
      };
      const durableId = await api.createTask(
        deps.backgroundShellTask,
        input,
        { key: "shell-bg", ownership: { kind: "conversation" }, background: true },
        context,
      );
      const taskId = BackgroundTaskId.from(durableId);

      if (args.background === true) {
        const status = await waitForLaunchStatus(api, durableId, context);
        const text =
          status === "queued"
            ? `Queued background task ${taskId} (background slots are currently full). It will start automatically when a slot frees up and you will be notified when it finishes.`
            : `Started background task ${taskId}. You will be notified when it finishes.`;
        return backgroundStartedResult(meta, taskId, "", false, text, status);
      }

      const handoffMs = afterMs ?? 0;
      if (api.wake !== undefined) {
        const task = await api.getTask(durableId, context);
        if (task !== undefined && task.state.status === "terminal") {
          return finishedResultFromTask(task as unknown as OutcomeTask, meta, maxBytes);
        }
        const record = task === undefined ? undefined : backgroundTaskRecordFromTask(task);
        const slice =
          record?.logPath === undefined
            ? undefined
            : await readTaskOutput(record, { mode: "tail", bytes: maxBytes }).catch(
                () => undefined,
              );
        const tail = slice?.text ?? "";
        const notice = `Still running after ${handoffMs}ms; moved to background task ${taskId}. You will be notified when it finishes.`;
        const status = task === undefined ? "running" : launchStatusOf(task);
        return backgroundStartedResult(
          meta,
          taskId,
          tail,
          slice?.truncated ?? false,
          tail === "" ? notice : `${tail}\n${notice}`,
          status,
        );
      }

      const until = await api.memo<number>("shell.handoffUntil", api.now() + handoffMs, context);
      return { kind: "sleep", until, signals: [ShellDone.key("done")] };
    },
  });

  const fallbackRule =
    shell === "bash"
      ? "Use bash for builds, tests, and system commands. Quote paths with spaces, prefer non-interactive commands, and use POSIX shell syntax (/dev/null, not NUL or $null)."
      : "Use powershell for PowerShell scripts and Windows-native commands; prefer non-interactive commands, and use PowerShell syntax ($null rather than /dev/null or NUL).";
  const inherited = getToolPromptMeta(base);
  return withToolPromptMeta(
    tool as ToolRegistration,
    {
      promptSnippet: `Execute ${shell === "bash" ? "bash" : "PowerShell"} commands, foreground or background`,
      promptGuidelines: [
        ...(inherited === undefined ? [fallbackRule] : []),
        "Use background: true for long-running commands when you can continue other work; long foreground commands may also move to the background and report completion automatically.",
      ],
    },
    base,
  );
}
