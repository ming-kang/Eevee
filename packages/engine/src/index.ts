export { ENGINE_PROTOCOL_VERSION, ENGINE_VERSION } from "./constants.ts";
export {
  type DataDirLayout,
  dataDirLayout,
  ENGINE_DB_FILE,
  ENGINE_STATE_FILE,
  PROJECT_DB_FILE,
  type ProjectPaths,
  projectPaths,
  resolveDataDir,
} from "./data-dir.ts";
export { type ListDirectoriesOptions, listDirectories } from "./directory-list.ts";
export {
  createDirectoryPicker,
  type DirectoryPicker,
  type DirectoryPickerOptions,
  type PickerCommandResult,
  type PickerCommandRunner,
} from "./directory-picker.ts";
export {
  Engine,
  EngineError,
  type EngineErrorOptions,
  type EngineMcpAccessor,
  type EngineOptions,
  type ExportConfigOptions,
  type GlobalMcpHandle,
  type ListEntriesParams,
  type LoginSseFrame,
  type OpenProjectStorage,
  type OwnedTaskStream,
  type OwnedTaskStreamCallbacks,
  type PoolStateEvent,
  type ProjectFrame,
  type ProjectMcpHandle,
  type ProjectsHandle,
  type ProvidersHandle,
  type ScopedMcpHandle,
  type SettingsHandle,
  type SkillsHandle,
  StoreValidationError,
  type TaskOwner,
} from "./engine.ts";
export {
  type EngineHttpServer,
  type EngineHttpServerOptions,
  startEngineHttpServer,
} from "./http.ts";
export {
  assertWorkspacesReady,
  checkModelSlotReady,
  checkWorkspaceDir,
  computeReadinessReport,
  createProjectAssertReady,
  type EngineRecoveryState,
} from "./readiness.ts";
export {
  type EngineRuntimeState,
  isProcessAlive,
  readEnginePid,
  readEngineState,
} from "./runtime-state.ts";
export {
  DEFAULT_ENGINE_HOST,
  DEFAULT_ENGINE_PORT,
  type ForegroundEngineHandle,
  type StartForegroundEngineOptions,
  startForegroundEngine,
} from "./server.ts";
export {
  EngineStore,
  IncompatibleStoreError,
  mergeModelSlots,
  mergeToolsSettings,
  normalizeWorkspaces,
  type ProjectMcpEntry,
  type UpdateProjectInput,
} from "./store.ts";
export {
  buildUserMessageContent,
  type ReadWorkspaceFileResult,
  type ResolvedFileMention,
  readWorkspaceFile,
  resolveFileMentions,
} from "./workspace-attachments.ts";
export {
  listWorkspaceTree,
  mimeForPath,
  resolveInsideWorkspace,
  searchWorkspaceFiles,
  WorkspaceFileIndex,
} from "./workspace-files.ts";
