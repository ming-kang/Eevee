declare const __EEVEE_VERSION__: string;
export const ENGINE_VERSION = typeof __EEVEE_VERSION__ === "string" ? __EEVEE_VERSION__ : "dev";
export { isProcessAlive } from "@eevee/agent";
export { dataDirLayout, resolveDataDir } from "./data-dir.ts";
export {
  type EngineRuntimeState,
  readEnginePid,
  readEngineState,
} from "./runtime-state.ts";
