import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareVersions,
  ENGINE_VERSION,
  type EngineRuntimeState,
  fetchLatestVersion,
  NPM_PACKAGE_NAME,
} from "@eevee/engine/runtime";
import { getEngineStatus, type RestartOptions, restartEngine } from "./lifecycle.ts";

type CommandRunner = (command: string, args: readonly string[], cwd?: string) => void;

export function resolveUpdateCommand(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { readonly file: string; readonly args: readonly string[] } {
  if (platform === "win32") {
    return {
      file: env.ComSpec || "cmd.exe",
      args: ["/d", "/c", command, ...args],
    };
  }
  return { file: command, args };
}

function defaultRunCommand(command: string, args: readonly string[], cwd?: string): void {
  const resolved = resolveUpdateCommand(command, args);
  const result = spawnSync(resolved.file, resolved.args, {
    cwd,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Update failed: ${[command, ...args].join(" ")}`);
  }
}

type UpdateOptions = {
  readonly check?: boolean;
  readonly npm?: boolean;
  readonly entry?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly repoRoot?: string;
  readonly currentVersion?: string;
  readonly registryUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly runCommand?: CommandRunner;
  readonly getStatus?: (env: NodeJS.ProcessEnv) => Promise<EngineRuntimeState | undefined>;
  readonly restart?: (
    entry: string,
    env: NodeJS.ProcessEnv,
    options?: RestartOptions,
  ) => Promise<EngineRuntimeState>;
};

type UpdateResult =
  | {
      readonly mode: "git";
      readonly checkedOnly: boolean;
      readonly updated: boolean;
      readonly restarted: boolean;
      readonly currentVersion: string;
    }
  | {
      readonly mode: "npm";
      readonly checkedOnly: boolean;
      readonly updated: boolean;
      readonly updateAvailable: boolean;
      readonly restarted: boolean;
      readonly currentVersion: string;
      readonly latestVersion: string;
    };

export async function update(options: UpdateOptions = {}): Promise<UpdateResult> {
  const env = options.env ?? process.env;
  const entry = options.entry ?? fileURLToPath(new URL("./index.ts", import.meta.url));
  const explicitRepoRoot = options.repoRoot !== undefined;
  const repoRoot = options.repoRoot ?? fileURLToPath(new URL("../../../", import.meta.url));
  const currentVersion = options.currentVersion ?? ENGINE_VERSION;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const getStatus = options.getStatus ?? getEngineStatus;
  const restart = options.restart ?? restartEngine;
  const isGitCheckout =
    options.npm !== true &&
    existsSync(join(repoRoot, ".git")) &&
    (explicitRepoRoot || existsSync(join(repoRoot, "apps", "cli", "src", "index.ts")));

  if (isGitCheckout) {
    if (options.check) {
      console.log(
        `Git source checkout detected (v${currentVersion}). Pull newer commits and run "ev update" to rebuild.`,
      );
      return {
        mode: "git",
        checkedOnly: true,
        updated: false,
        restarted: false,
        currentVersion,
      };
    }
    const running = await getStatus(env);
    console.log("Rebuilding the current checkout. Pull newer source first if needed.");
    runCommand("npm", ["ci", "--ignore-scripts"], repoRoot);
    runCommand("npm", ["run", "build"], repoRoot);
    let restarted = false;
    if (running !== undefined) {
      await restart(entry, env, { open: false });
      restarted = true;
    }
    return {
      mode: "git",
      checkedOnly: false,
      updated: true,
      restarted,
      currentVersion,
    };
  }

  const latestVersion = await fetchLatestVersion(options.registryUrl, options.fetch);
  const updateAvailable = compareVersions(currentVersion, latestVersion) < 0;

  if (options.check) {
    if (updateAvailable) {
      console.log(`Update available: ${currentVersion} -> ${latestVersion}`);
    } else {
      console.log(`Eevee is up to date (${currentVersion}, latest ${latestVersion})`);
    }
    return {
      mode: "npm",
      checkedOnly: true,
      updated: false,
      updateAvailable,
      restarted: false,
      currentVersion,
      latestVersion,
    };
  }

  if (!updateAvailable) {
    console.log(`Eevee is already up to date (${currentVersion})`);
    return {
      mode: "npm",
      checkedOnly: false,
      updated: false,
      updateAvailable: false,
      restarted: false,
      currentVersion,
      latestVersion,
    };
  }

  const running = await getStatus(env);
  console.log(`Updating ${NPM_PACKAGE_NAME} from ${currentVersion} to ${latestVersion}...`);
  runCommand("npm", ["install", "-g", `${NPM_PACKAGE_NAME}@latest`, "--ignore-scripts"]);
  let restarted = false;
  if (running !== undefined) {
    await restart(entry, env, { open: false });
    restarted = true;
  }
  return {
    mode: "npm",
    checkedOnly: false,
    updated: true,
    updateAvailable: true,
    restarted,
    currentVersion,
    latestVersion,
  };
}
