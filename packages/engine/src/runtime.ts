export const ENGINE_VERSION = "0.0.4";
export { dataDirLayout, resolveDataDir } from "./data-dir.ts";
export {
  type EngineRuntimeState,
  isProcessAlive,
  readEnginePid,
  readEngineState,
} from "./runtime-state.ts";
