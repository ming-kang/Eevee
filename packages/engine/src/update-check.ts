import { errorMessage } from "@eevee/agent";
import type { UpdateCheckResponse } from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import { compareVersions, fetchRelease, installation, installedVersion } from "./release.ts";
import { ENGINE_VERSION } from "./runtime.ts";

export async function checkForUpdate(
  currentVersion = ENGINE_VERSION,
  install = installation(),
  latest = fetchRelease,
): Promise<UpdateCheckResponse> {
  try {
    if (!install) return { currentVersion, latestVersion: currentVersion, action: "none" };
    const selected = installedVersion(install.root);
    if (compareVersions(currentVersion, selected) < 0) {
      return { currentVersion, latestVersion: selected, action: "restart" };
    }
    const release = await latest(install.feed);
    const action =
      compareVersions(currentVersion, release.version) >= 0
        ? "none"
        : compareVersions(currentVersion, release.automaticFrom) < 0
          ? "confirm"
          : "update";
    return { currentVersion, latestVersion: release.version, action };
  } catch (error) {
    throw new EngineError("update_check_failed", "Could not check for a new version", {
      detail: errorMessage(error),
    });
  }
}
