import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_VERSION, type EngineRuntimeState } from "@eevee/engine/runtime";
import { getEngineStatus, type RestartOptions, restartEngine } from "./lifecycle.ts";

export const NPM_PACKAGE_NAME = "@astralyn/eevee";
export const NPM_REGISTRY_LATEST_URL = `https://registry.npmjs.org/${NPM_PACKAGE_NAME}/latest`;

type ParsedVersion = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: string | undefined;
};

function parseVersion(value: string): ParsedVersion | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    value.trim(),
  );
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
  };
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return a === b ? 0 : a < b ? -1 : 1;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === undefined) return 1;
  if (pb.prerelease === undefined) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

export type CommandRunner = (command: string, args: readonly string[], cwd?: string) => void;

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

export type UpdateOptions = {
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

export type UpdateResult =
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

async function fetchLatestNpmVersion(
  registryUrl: string,
  fetchFn: typeof globalThis.fetch,
): Promise<string> {
  const response = await fetchFn(registryUrl, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Failed to check npm registry (HTTP ${response.status})`);
  }
  const body = (await response.json()) as { version?: unknown };
  if (typeof body.version !== "string" || body.version.trim().length === 0) {
    throw new Error("Invalid response from npm registry: missing version");
  }
  return body.version.trim();
}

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

  const latestVersion = await fetchLatestNpmVersion(
    options.registryUrl ?? NPM_REGISTRY_LATEST_URL,
    options.fetch ?? globalThis.fetch,
  );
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
