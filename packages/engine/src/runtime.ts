export const ENGINE_VERSION = "0.0.4";
export { isProcessAlive } from "@eevee/agent";
export { dataDirLayout, resolveDataDir } from "./data-dir.ts";
export { compareVersions, fetchLatestVersion, NPM_PACKAGE_NAME } from "./release.ts";
export {
  type EngineRuntimeState,
  readEnginePid,
  readEngineState,
} from "./runtime-state.ts";
