import { rm } from "node:fs/promises";
import type { Context } from "@earendil-works/chord/context";
import {
  defineTool,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
  type ToolTaskInput,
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
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../shared/truncate.ts";
import {
  type BackgroundShellInput,
  type ShellResult,
  ShellTaskCountsDoc,
  trackActiveShellTask,
} from "./docs.ts";
import { ShellWaiter } from "./shell-handoff.ts";
import type { BackgroundShellTask } from "./shell-task.ts";

export const DEFAULT_BACKGROUND_AFTER_MS = 30_000;
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;

type ShellArgs = {
  readonly command: string;
  readonly timeout?: number;
  readonly async?: boolean;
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
  readonly getHarness?: () => object;
  readonly closing?: AbortSignal;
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

function handleResult(
  meta: ShellMeta,
  taskId: BackgroundTaskId,
  retained?: { text: string; truncated: boolean },
): ToolExecutionResult {
  const output = retained?.text ?? "";
  const truncated = retained?.truncated ?? false;
  const notice = retained
    ? `Background task ${taskId} detached from this tool call. You will be notified when it finishes.`
    : `Submitted background task ${taskId}. You will be notified when it finishes.`;
  return {
    output: [{ type: "text", text: output ? `${output}\n${notice}` : notice }],
    structuredOutput: { output, truncated, taskId },
    details: {
      ...baseShellDetails(meta),
      backgrounded: true,
      taskId,
      ...(truncated ? { truncated: true } : {}),
    },
  };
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

async function inlineResult(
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
  } else if (retained.truncated && result.logError !== undefined) {
    api.diagnostic({
      severity: "warn",
      code: "full_output",
      message: `Full output was not saved: ${result.logError}`,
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
  if (failure === undefined)
    return { output: [{ type: "text", text: retained.text }], structuredOutput, details };
  return {
    output: [
      {
        type: "text",
        text:
          retained.text === "" && failure.code !== "exit_code" ? failure.message : retained.text,
      },
    ],
    structuredOutput,
    details,
    isError: true,
    diagnostics: [{ severity: "error", ...failure }],
  };
}

const CLOSING_ABORT = Symbol("shell-closing");
const CLOSING_MESSAGE = "Eevee is shutting down; new shell commands are not accepted.";

export function createBackgroundShellTool(deps: BackgroundShellToolDeps): ToolRegistration {
  const { shell, baseOptions = {} } = deps;
  const base = shell === "bash" ? createBashTool(baseOptions) : createPowerShellTool(baseOptions);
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
      env: { ...deps.extraEnv?.() },
      inheritEnv: true,
    };
    await baseOptions.prepare?.(execution, api, context);
    return execution;
  };

  const waitAttached = async (
    durableId: TaskId<ShellResult>,
    meta: ShellMeta,
    waiter: ShellWaiter,
    api: ToolExecutionApi,
    context: Context,
  ): Promise<ToolExecutionResult> => {
    const taskId = BackgroundTaskId.from(durableId);
    if (waiter.caller.mode === "model") {
      await api.details({ ...baseShellDetails(meta), backgrounded: false, taskId }, context);
    }
    const finished = api.waitForTask(durableId, context);
    const first = await Promise.race([finished, waiter.detached]);
    if (first === true) return handleResult(meta, taskId, api.retainedOutput());
    if (first === false) return errorText("Command aborted", "aborted");
    const { outcome } = first.state;
    if (outcome.result?.detached) return handleResult(meta, taskId, api.retainedOutput());
    if (outcome.result) return inlineResult(outcome.result, meta, api);
    if (outcome.status === "aborted") return errorText("Command aborted", "aborted");
    return errorText(outcome.error?.message ?? outcome.reason ?? "Command failed", "failed");
  };

  const tool = defineTool({
    name: shell,
    description: `${base.description} Runs synchronously by default, streaming output live; long-running foreground commands move to a background task after a short wait and report completion automatically. Use async: true to submit a background task immediately and get a taskId (e.g. task-138) without waiting. Code mode and nested calls run strictly synchronously unless async: true is passed. ${shellGuidance}`,
    parameters: obj({
      command: str({ description: `${label} command to execute` }),
      timeout: opt(
        num({
          description: "Timeout in seconds from execution start (optional, no default timeout)",
        }),
      ),
      async: opt(
        bool({
          description:
            "Submit a background task immediately and return a taskId (e.g. task-138) without waiting for the command",
        }),
      ),
    }),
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
            description: "Exact background task ID, when async or moved to background",
          }),
        ),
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
      if (deps.closing?.aborted) return errorText(CLOSING_MESSAGE, "closing");
      const env = api.env;
      if (env === undefined) {
        return errorText(
          "This tool needs a workspace environment, which this conversation does not have.",
          "no_env",
        );
      }

      const meta: ShellMeta = {
        shell,
        command: args.command,
        ...(env.cwd === undefined ? {} : { cwd: env.cwd }),
        ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
      };
      const execution = await preparedExecution(args.command, api, context);
      const self = args.async ? undefined : await api.getTask(api.taskId, context);
      const mode = (self?.input as ToolTaskInput | undefined)?.kind;
      const afterMs = mode === "model" ? deps.backgroundAfterMs() : undefined;
      const waiter = args.async
        ? undefined
        : new ShellWaiter(
            api.taskId,
            mode ?? "nested",
            (text) => api.output(text),
            deps.getHarness?.(),
          );
      const input: BackgroundShellInput = {
        command: execution.command,
        shell,
        ...(execution.cwd === undefined ? {} : { cwd: execution.cwd }),
        ...(args.timeout === undefined ? {} : { timeout: args.timeout }),
        ...(Object.keys(execution.env).length === 0 ? {} : { env: execution.env }),
        inheritEnv: execution.inheritEnv,
        caller: waiter?.caller ?? { mode: "async", toolTaskId: api.taskId },
        ...(afterMs === undefined ? {} : { handoffAt: api.now() + afterMs }),
      };

      const cancel = () => waiter?.close();
      context.abortSignal?.addEventListener("abort", cancel, { once: true });
      try {
        const durableId = await api
          .commit(async (tx) => {
            if (deps.closing?.aborted) throw CLOSING_ABORT;
            const counts = waiter
              ? undefined
              : await tx.doc(ShellTaskCountsDoc, api.conversationId);
            if (deps.closing?.aborted) throw CLOSING_ABORT;
            const id = await tx.createTask(deps.backgroundShellTask, input, {
              ownership: { kind: "conversation" },
              background: true,
            });
            if (deps.closing?.aborted) throw CLOSING_ABORT;
            if (counts) trackActiveShellTask(counts, id);
            return id;
          }, context)
          .catch((error: unknown) => {
            if (error === CLOSING_ABORT) return undefined;
            throw error;
          });
        if (durableId === undefined) return errorText(CLOSING_MESSAGE, "closing");
        if (!waiter) return handleResult(meta, BackgroundTaskId.from(durableId));
        return await waitAttached(durableId, meta, waiter, api, context);
      } finally {
        context.abortSignal?.removeEventListener("abort", cancel);
        waiter?.close();
      }
    },
  });

  return tool as ToolRegistration;
}
