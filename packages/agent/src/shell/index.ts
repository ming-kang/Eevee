export {
  isLegacyWslBashPath,
  POWERSHELL_UTF8_PREAMBLE,
  type ResolvedPowerShell,
  resolvePowerShell,
  resolveWindowsBash,
  WINDOWS_POWERSHELL_EXIT_SUFFIX,
} from "./discovery.ts";
export { createManagedExecutionEnv } from "./env.ts";
export { createMountLoader, parseMounts, rewriteMsysPath } from "./mounts.ts";
export { normalizePosixBashCommand } from "./normalize.ts";
