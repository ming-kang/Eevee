export {
  BASE_EXTENSION,
  createBaseExtension,
  discoverSkillsWithDiagnostics,
  expandSkillReferences,
  resolveSkillTriggerMode,
} from "./context/index.ts";
export { discoverPromptTemplates, expandPromptTemplate } from "./context/prompt-templates.ts";
export { compactionReserveTokens } from "./extensions/cached-compaction/barrier.ts";
export {
  type CachedCompactionOptions,
  type CheckpointProvider,
  checkpointSummary,
  computeFileLists,
  createCachedCompactionExtension,
  createFileOpsCollector,
  extractFileOps,
} from "./extensions/cached-compaction/index.ts";
export { createCodemodeExtension } from "./extensions/codemode/index.ts";
export {
  createCodingToolsExtension,
  createFileReader,
  findTool,
  grepTool,
  lsTool,
} from "./extensions/coding-tools/index.ts";
export { exactFileEnv, readPreview } from "./extensions/coding-tools/write-guard.ts";
export { AGENT_EXTENSIONS } from "./extensions/index.ts";
export {
  abortActiveShellTasks,
  abortBackgroundTask,
  BACKGROUND_SHELL_TASK_NAME,
  type BackgroundShellCheckpoint,
  type BackgroundShellInput,
  type BackgroundShellTask,
  type BackgroundTaskRecord,
  type BackgroundTaskStatus,
  backgroundTaskRecordFromTask,
  createBackgroundShellTask,
  createBackgroundShellTool,
  createTasksExtension,
  createTasksTool,
  DEFAULT_BACKGROUND_AFTER_MS,
  describeTaskOutcome,
  durableTaskIdOf,
  formatTaskSummaryLine,
  getConversationTask,
  handoffConversationTask,
  isOwnedBackgroundShellTask,
  isOwnedShellTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  type KillConversationTaskOperations,
  killConversationTask,
  LOST_TASK_HANDLE_DETAIL,
  listConversationTasks,
  MAX_FILTER_SCAN_BYTES,
  notifyTaskOutput,
  type OutputReadOptions,
  type OutputSlice,
  observeConversationTask,
  openTaskStream,
  pendingTasksInTx,
  readOutputFileSlice,
  readTaskOutput,
  reconcileShellTaskCounts,
  runningTasksNote,
  type ShellResult,
  ShellTaskCountsDoc,
  type ShellTaskCountsDocValue,
  type ShellTaskDeps,
  scanBackgroundShellTasks,
  shellTaskCountsOf,
  sliceOutputBytes,
  subscribeTaskOutput,
  TASK_READ_DEFAULT_BYTES,
  TASK_READ_MAX_BYTES,
  TASK_READ_MIN_BYTES,
  type TaskCompletionNotice,
  type TaskCompletionNotifier,
  type TaskLogPath,
  type TaskLogStatus,
  TaskLogUnavailableError,
  type TaskStream,
  type TaskStreamOptions,
  type TasksExtensionOptions,
  taskStatusPhase,
  textResult,
  utf8TailBytes,
} from "./extensions/tasks/index.ts";
export type { ModelChoice } from "./models/index.ts";
export {
  type ConfigValueFailure,
  getConfigValueEnvVarNames,
  isCommandConfigValue,
  resolveConfigRecordStrict,
} from "./shared/config-value.ts";
export {
  withFileLock,
  writeFileAtomic,
} from "./shared/file-lock.ts";
export { errorCode, errorMessage, isEnoent, isProcessAlive, isRecord } from "./shared/guards.ts";
export {
  createIgnoreRule,
  type IgnoreRule,
  isIgnoredByRules,
} from "./shared/ignore.ts";
export { canonicalJson, parseJsonc } from "./shared/json.ts";
export { expandHome } from "./shared/paths.ts";
export {
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  utf8HeadClip,
  utf8TailClip,
} from "./shared/truncate.ts";
export { createManagedExecutionEnv } from "./shell/index.ts";
