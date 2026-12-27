import { spawn } from "node:child_process";
import {
  compareVersions,
  fetchRelease,
  installation,
  installedVersion,
} from "@eevee/engine/release";
import { installRelease } from "./installation.ts";

export type UpdateOptions = { check?: boolean; automatic?: boolean; allowBreaking?: boolean };

export async function update(options: UpdateOptions) {
  const install = installation();
  if (!install)
    throw new Error(
      "Development build. Update the checkout and run npm ci --ignore-scripts and npm run build.",
    );
  const current = installedVersion(install.root);
  const release = await fetchRelease(install.feed);
  if (compareVersions(current, release.version) >= 0) {
    if (!options.automatic) console.log(`Eevee is up to date (${current}).`);
    return;
  }
  if (options.check) {
    console.log(`Update available: ${current} -> ${release.version}`);
    if (compareVersions(current, release.automaticFrom) < 0)
      console.log("Manual confirmation required. Read the release notes before updating.");
    return;
  }
  if (await installRelease(install, release, options)) {
    console.log(
      `Installed Eevee ${release.version}. Running work was not interrupted. Use ev restart to switch a running Engine.`,
    );
  }
}

export function startAutomaticUpdates(entry: string, env: NodeJS.ProcessEnv): () => void {
  if (env.PI_OFFLINE || env.EEVEE_NO_AUTO_UPDATE === "1" || !installation()) return () => {};
  const check = () => {
    const child = spawn(process.execPath, [entry, "update", "--automatic"], {
      env,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("error", (error) => console.warn(`Could not check for updates: ${error.message}`));
    child.unref();
  };
  check();
  const timer = setInterval(check, 6 * 60 * 60_000).unref();
  return () => clearInterval(timer);
}
