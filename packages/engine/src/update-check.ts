import { errorMessage } from "@eevee/agent";
import type { UpdateCheckResponse } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { compareVersions, fetchLatestVersion } from "./release.ts";
import { ENGINE_VERSION } from "./runtime.ts";

export async function checkForUpdate(
  currentVersion: string = ENGINE_VERSION,
  latest: () => Promise<string> = fetchLatestVersion,
): Promise<UpdateCheckResponse> {
  try {
    const latestVersion = await latest();
    return {
      currentVersion,
      latestVersion,
      updateAvailable: compareVersions(currentVersion, latestVersion) < 0,
    };
  } catch (error) {
    throw new EngineError("update_check_failed", "Could not check for a new version", {
      detail: errorMessage(error),
    });
  }
}
