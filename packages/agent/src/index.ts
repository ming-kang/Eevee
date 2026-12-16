export {
  BASE_EXTENSION,
  createBaseExtension,
  discoverSkillsWithDiagnostics,
  expandSkillReferences,
  getToolPromptMeta,
  renderRulesSection,
  renderToolsSection,
  resolveSkillTriggerMode,
  withToolPromptMeta,
} from "./context/index.ts";
export { discoverPromptTemplates, expandPromptTemplate } from "./context/prompt-templates.ts";
export {
  type CachedCompactionEvent,
  type CachedCompactionOptions,
  type CheckpointProvider,
  type ContextSnapshot,
  checkpointSummary,
  computeFileLists,
  createCachedCompactionExtension,
  extractFileOps,
  keptStart,
  summaryInstruction,
} from "./extensions/cached-compaction/index.ts";
export { createCodemodeExtension } from "./extensions/codemode/index.ts";
export { createCodingToolsExtension } from "./extensions/coding-tools/index.ts";
export { AGENT_EXTENSIONS } from "./extensions/index.ts";
export { createShellPathsExtension } from "./extensions/shell-paths/index.ts";
export {
  type BackgroundTaskRecord,
  createTasksExtension,
  DEFAULT_BACKGROUND_AFTER_MS,
  getConversationTask,
  isTaskActiveStatus,
  isTaskTerminalStatus,
  type KillConversationTaskOperations,
  killConversationTask,
  listConversationTasks,
  type OutputReadOptions,
  type OutputSlice,
  observeConversationTask,
  pendingTasksInTx,
  type RunningCommand,
  readOutputFileSlice,
  resolveTaskId,
  runningTasksNote,
  sliceRetainedOutput,
  TASK_DOCUMENT_KINDS,
  TASK_READ_MAX_BYTES,
  TASK_RECORD_DOC_KIND,
  TaskLogUnavailableError,
  TaskManager,
  type TaskStream,
  type TaskTransitionHook,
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
export { errorCode, errorMessage, isEnoent, isRecord } from "./shared/guards.ts";
export {
  createIgnoreRule,
  type IgnoreRule,
  isIgnoredByRules,
} from "./shared/ignore.ts";
export { parseJsonc } from "./shared/json.ts";
export { expandHome } from "./shared/paths.ts";
export { formatSize, utf8HeadClip } from "./shared/truncate.ts";
export { createManagedExecutionEnv } from "./shell/index.ts";
