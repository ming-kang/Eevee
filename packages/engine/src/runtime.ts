export const ENGINE_VERSION = "0.0.2";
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
export {
  claimEnginePid,
  type EngineRuntimeState,
  isProcessAlive,
  readEnginePid,
  readEngineState,
  removeEngineState,
  writeEngineState,
} from "./runtime-state.ts";
