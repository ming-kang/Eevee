import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConversationId,
  defineExtension,
  type Harness,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { BashToolOptions, PowerShellToolOptions } from "@earendil-works/pi-durable/tools";
import type { BackgroundTaskId } from "@eevee/protocol";
import { AGENT_EXTENSIONS } from "../index.ts";
import type { ShellRun } from "./shell-run.ts";
import {
  type BackgroundShellTask,
  createBackgroundShellTask,
  type ShellSlotCoordinator,
  ShellSlotCoordinator as ShellSlotCoordinatorClass,
  type TaskCompletionNotifier,
} from "./shell-task.ts";
import { createBackgroundShellTool, DEFAULT_BACKGROUND_AFTER_MS } from "./shell-tool.ts";
import { createTasksTool } from "./tasks-tool.ts";

export type TasksExtensionOptions = {
  readonly backgroundAfterMs?: number | (() => number);
  readonly env?: () => Record<string, string> | undefined;
  readonly logPath?: (conversationId: ConversationId, taskId: BackgroundTaskId) => string;
  readonly maxLogBytes?: number;
  readonly maxActivePerConversation?: number;
  readonly maxActiveTotal?: number;
  readonly bash?: BashToolOptions;
  readonly powerShell?: boolean | PowerShellToolOptions;
  readonly getHarness?: () => Pick<Harness, "getTask" | "abortTask" | "waitForTask">;
  readonly notifyCompletion?: TaskCompletionNotifier;
};

export function createTasksExtension(options: TasksExtensionOptions = {}) {
  const slots: ShellSlotCoordinator = new ShellSlotCoordinatorClass({
    ...(options.maxActivePerConversation === undefined
      ? {}
      : { maxPerConversation: options.maxActivePerConversation }),
    ...(options.maxActiveTotal === undefined ? {} : { maxTotal: options.maxActiveTotal }),
  });
  const runs = new Map<number, ShellRun>();
  const logPath =
    options.logPath ??
    ((conversationId: ConversationId, taskId: BackgroundTaskId) =>
      join(tmpdir(), "eevee-tasks", `${conversationId}-${taskId}.log`));
  const backgroundShellTask: BackgroundShellTask = createBackgroundShellTask({
    logPath,
    slots,
    runs,
    ...(options.maxLogBytes === undefined ? {} : { maxLogBytes: options.maxLogBytes }),
    ...(options.getHarness === undefined ? {} : { getHarness: options.getHarness }),
    ...(options.powerShell === undefined ? {} : { powerShell: options.powerShell }),
    ...(options.notifyCompletion === undefined
      ? {}
      : { notifyCompletion: options.notifyCompletion }),
  });
  const backgroundAfterMs = (): number | undefined => {
    const configured = options.backgroundAfterMs;
    const ms = typeof configured === "function" ? configured() : configured;
    const value = ms ?? DEFAULT_BACKGROUND_AFTER_MS;
    return value > 0 && Number.isFinite(value) ? value : undefined;
  };

  const shellDeps = {
    backgroundAfterMs,
    backgroundShellTask,
    slots,
    runs,
    logPath,
    ...(options.maxLogBytes === undefined ? {} : { maxLogBytes: options.maxLogBytes }),
    ...(options.env === undefined ? {} : { extraEnv: options.env }),
  };
  const tools: ToolRegistration[] = [
    createBackgroundShellTool({
      ...shellDeps,
      shell: "bash",
      ...(options.bash === undefined ? {} : { baseOptions: options.bash }),
    }),
  ];
  if (options.powerShell !== undefined && options.powerShell !== false) {
    tools.push(
      createBackgroundShellTool({
        ...shellDeps,
        shell: "powershell",
        ...(typeof options.powerShell === "object" ? { baseOptions: options.powerShell } : {}),
      }),
    );
  }
  tools.push(
    createTasksTool(options.getHarness === undefined ? {} : { getHarness: options.getHarness }),
  );

  return defineExtension<ToolRegistration>({
    name: AGENT_EXTENSIONS.tasks,
    tools,
    tasks: [backgroundShellTask],
  });
}

export {
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundShellCheckpoint,
  type BackgroundShellInput,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  backgroundTaskRecordFromTask,
  describeTaskOutcome,
  durableTaskIdOf,
  getConversationTask,
  isOwnedBackgroundShellTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  LOST_TASK_HANDLE_DETAIL,
  listConversationTasks,
  pendingTasksInTx,
  type ShellResult,
  ShellTaskCountsDoc,
  TASKS_TOOL_NAME,
} from "./docs.ts";
export {
  MAX_FILTER_SCAN_BYTES,
  type OutputReadOptions,
  type OutputSlice,
  readOutputFileSlice,
  readTaskOutput,
  sliceOutputBytes,
  TASK_READ_DEFAULT_BYTES,
  TASK_READ_MAX_BYTES,
  TASK_READ_MIN_BYTES,
  type TaskLogStatus,
  TaskLogUnavailableError,
  utf8TailBytes,
} from "./output.ts";
export {
  abortActiveBackgroundTasks,
  abortBackgroundTask,
  type BackgroundShellTask,
  createBackgroundShellTask,
  notifyTaskOutput,
  ShellSlotCoordinator,
  type ShellTaskDeps,
  subscribeTaskOutput,
  type TaskCompletionNotice,
  type TaskCompletionNotifier,
} from "./shell-task.ts";
export { createBackgroundShellTool, DEFAULT_BACKGROUND_AFTER_MS } from "./shell-tool.ts";
export {
  observeConversationTask,
  openTaskStream,
  type TaskStream,
  type TaskStreamOptions,
  taskStatusPhase,
} from "./stream.ts";
export {
  createTasksTool,
  formatTaskSummaryLine,
  type KillConversationTaskOperations,
  killConversationTask,
  runningTasksNote,
  textResult,
} from "./tasks-tool.ts";
