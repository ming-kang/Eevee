import { rm } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineTool,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
  type BashExecution,
  type BashToolOptions,
  createBashTool,
  createPowerShellTool,
  type PowerShellToolOptions,
} from "@earendil-works/pi-durable/tools";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { BackgroundTaskId, type ShellToolDetails, type TaskShell } from "@eevee/protocol";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../shared/truncate.ts";
import type { BackgroundShellCheckpoint, BackgroundShellInput, ShellResult } from "./docs.ts";
import { DEFAULT_MAX_LOG_BYTES, ShellRun, TaskLogWriter } from "./shell-run.ts";
import type { BackgroundShellTask, ShellSlotCoordinator } from "./shell-task.ts";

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
  readonly runs: Map<number, ShellRun>;
  readonly logPath: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly maxLogBytes?: number;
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

function failureOf(
  result: ShellResult,
  timeout: number | undefined,
): { readonly code: string; readonly message: string } | undefined {
  switch (result.status) {
    case "completed":
      return undefined;
    case "timed_out":
      return { code: "timeout", message: `Command timed out after ${timeout ?? "?"} seconds` };
    case "cancelled":
      return { code: "aborted", message: "Command aborted" };
    default:
      return result.exitCode === undefined
        ? { code: "failed", message: result.error ?? "Command failed" }
        : { code: "exit_code", message: `Command exited with code ${result.exitCode}` };
  }
}

async function foregroundResult(
  result: ShellResult,
  meta: ShellMeta,
  api: ToolExecutionApi,
): Promise<ToolExecutionResult> {
  const retained = api.retainedOutput();
  const log = result.logError === undefined ? result.logPath : undefined;
  const spillPath = retained.truncated ? log : undefined;
  if (log !== undefined && spillPath === undefined) await rm(log, { force: true }).catch(() => {});
  if (spillPath !== undefined) {
    api.diagnostic({
      severity: "info",
      code: "full_output",
      message: result.logTruncated
        ? `Output up to the log size limit: ${spillPath}`
        : `Full output: ${spillPath}`,
    });
  }
  const details: ShellToolDetails = {
    ...baseShellDetails(meta),
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result.status === "timed_out" ? { timedOut: true } : {}),
    ...(result.status === "cancelled" ? { aborted: true } : {}),
    ...(spillPath === undefined ? {} : { spillPath }),
    ...(retained.truncated ? { truncated: true } : {}),
  };
  const structuredOutput = {
    output: retained.text,
    truncated: retained.truncated,
    ...(spillPath === undefined ? {} : { fullOutputPath: spillPath }),
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
  };
  const failure = failureOf(result, meta.timeout);
  if (failure === undefined) return { structuredOutput, details };
  return {
    structuredOutput,
    details,
    isError: true,
    diagnostics: [{ severity: "error", ...failure }],
  };
}

async function settlesWithin(run: ShellRun, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([run.done, deadline]);
  clearTimeout(timer);
  return run.settled;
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
  const shellGuidance =
    shell === "bash"
      ? "Use bash for builds, tests, and system commands. Quote paths with spaces, prefer non-interactive commands, and use POSIX shell syntax (/dev/null, not NUL or $null)."
      : "Use powershell for PowerShell scripts and Windows-native commands; prefer non-interactive commands, and use PowerShell syntax ($null rather than /dev/null or NUL).";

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

  const runForeground = async (
    env: ExecutionEnv,
    input: BackgroundShellInput,
    meta: ShellMeta,
    afterMs: number,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult> => {
    const { conversationId } = api;
    const toolTaskId = api.taskId;
    const logPath = deps.logPath(conversationId, BackgroundTaskId.from(toolTaskId));
    const run = new ShellRun(
      {
        env,
        input,
        ...(baseOptions.programs === undefined ? {} : { programs: baseOptions.programs }),
        log: new TaskLogWriter(logPath, deps.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES),
        keepInMemory: { maxBytes, maxLines },
        onOutput: (text) => api.output(text),
      },
      context,
    );
    const unfollow = run.follow(context.abortSignal);
    try {
      if (await settlesWithin(run, afterMs)) {
        return await foregroundResult(await run.done, meta, api);
      }
      if (!deps.slots.tryAcquire(toolTaskId, conversationId)) {
        api.diagnostic({
          severity: "warn",
          code: "background_handoff_skipped",
          message: "Background slots full; continuing in foreground.",
        });
        return await foregroundResult(await run.done, meta, api);
      }
      void run.done.then(() => deps.slots.release(toolTaskId));
      deps.runs.set(toolTaskId, run);
      await run.openLog();
      const taskId = BackgroundTaskId.from(
        await api.createTask(
          deps.backgroundShellTask,
          { ...input, adopted: { toolTaskId, logPath } },
          { ownership: { kind: "conversation" }, background: true },
          context,
        ),
      );
      await Promise.race([run.claimed, run.done]);
      const { text, truncated } = api.retainedOutput();
      const notice = `Still running after ${afterMs}ms; moved to background task ${taskId}. You will be notified when it finishes.`;
      return backgroundStartedResult(
        meta,
        taskId,
        text,
        truncated,
        text === "" ? notice : `${text}\n${notice}`,
      );
    } catch (error) {
      run.abort();
      await run.done;
      deps.runs.delete(toolTaskId);
      throw error;
    } finally {
      unfollow();
    }
  };

  const tool = defineTool({
    name: shell,
    description: `${base.description} Use background: true for long-running commands when you can continue other work, returning an exact taskId instead of waiting; long foreground commands may also move to the background and report completion automatically. ${shellGuidance}`,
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
    ): Promise<ToolExecutionResult> => {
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
      };
      if (args.background !== true && afterMs !== undefined) {
        return runForeground(env, input, meta, afterMs, api, context);
      }

      const durableId = await api.createTask(
        deps.backgroundShellTask,
        input,
        { ownership: { kind: "conversation" }, background: true },
        context,
      );
      const taskId = BackgroundTaskId.from(durableId);
      const status = await waitForLaunchStatus(api, durableId, context);
      const text =
        status === "queued"
          ? `Queued background task ${taskId} (background slots are currently full). It will start automatically when a slot frees up and you will be notified when it finishes.`
          : `Started background task ${taskId}. You will be notified when it finishes.`;
      return backgroundStartedResult(meta, taskId, "", false, text, status);
    },
  });

  return tool as ToolRegistration;
}
