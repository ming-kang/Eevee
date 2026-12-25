import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ResolvedPowerShell } from "../../shell/index.ts";
import { AGENT_EXTENSIONS } from "../index.ts";
import { TaskManager } from "./runner.ts";
import { DEFAULT_BACKGROUND_AFTER_MS, makeShellWrap } from "./shell-wrap.ts";
import { createBackgroundShellTask } from "./task-def.ts";
import { createTasksTool } from "./tasks-tool.ts";

type TasksExtensionOptions = {
  readonly manager?: TaskManager;
  readonly backgroundAfterMs?: number | (() => number);
  readonly env?: () => Record<string, string> | undefined;
  readonly resolvePowerShell?: () => Promise<ResolvedPowerShell | undefined>;
};

export function createTasksExtension(options: TasksExtensionOptions = {}) {
  const manager = options.manager ?? new TaskManager();
  const backgroundShellTask = createBackgroundShellTask(manager);

  const backgroundAfterMs = (): number | undefined => {
    const configured = options.backgroundAfterMs;
    const ms = typeof configured === "function" ? configured() : configured;
    const value = ms ?? DEFAULT_BACKGROUND_AFTER_MS;
    return value > 0 && Number.isFinite(value) ? value : undefined;
  };

  const shellDeps = {
    manager,
    backgroundShellTask,
    backgroundAfterMs,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.resolvePowerShell === undefined
      ? {}
      : { resolvePowerShell: options.resolvePowerShell }),
  };

  return defineExtension<ToolRegistration>({
    name: AGENT_EXTENSIONS.tasks,
    tools: [createTasksTool(manager)],
    wraps: [makeShellWrap("bash", shellDeps), makeShellWrap("powershell", shellDeps)],
    tasks: [backgroundShellTask],
  });
}

export { RETAINED_OUTPUT_BYTES, type RunningCommand, startCommand } from "./command.ts";
export {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundTaskRecord,
  describeTaskOutcome,
  durableTaskIdOf,
  getConversationTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  listConversationTasks,
  pendingTasksInTx,
  TASK_RECORD_DOC_KIND,
  TaskRecordDoc,
  TasksBoardDoc,
} from "./docs.ts";
export {
  MAX_FILTER_SCAN_BYTES,
  needsDiskFallback,
  type OutputReadOptions,
  type OutputSlice,
  readOutputFileSlice,
  sliceRetainedOutput,
  TASK_READ_MAX_BYTES,
  TaskLogUnavailableError,
  utf8TailBytes,
} from "./output.ts";
export {
  type TaskCompletionHook,
  type TaskCompletionNotice,
  TaskManager,
  type TaskTransitionHook,
} from "./runner.ts";
export { DEFAULT_BACKGROUND_AFTER_MS } from "./shell-wrap.ts";
export { observeConversationTask, type TaskStream, taskStatusPhase } from "./stream.ts";
export { createBackgroundShellTask } from "./task-def.ts";
export {
  type KillConversationTaskOperations,
  killConversationTask,
  runningTasksNote,
} from "./tasks-tool.ts";
