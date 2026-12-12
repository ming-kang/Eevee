import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ProjectDeletion } from "./store.ts";

const AUTH_FILE = "auth.json";
const MODELS_FILE = "models.json";
const MODELS_STORE_FILE = "models-store.json";

export const ENGINE_DB_FILE = "engine.sqlite";
export const PROJECT_DB_FILE = "session.sqlite";
export const MEMORY_DB_FILE = "memory.sqlite";
export const ENGINE_STATE_FILE = "engine.json";

export type DataDirLayout = {
  readonly root: string;
  readonly authFile: string;
  readonly modelsFile: string;
  readonly modelsStoreFile: string;
  readonly engineDb: string;
  readonly pidFile: string;
  readonly stateFile: string;
  readonly engineStopFile: string;
  readonly daemonLogFile: string;
  readonly projectsDir: string;
  readonly trashDir: string;
};

export type ProjectPaths = {
  readonly dir: string;
  readonly sessionDb: string;
  readonly memoryDb: string;
  readonly logsDir: string;
};

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.EEVEE_HOME?.trim();
  if (override) return resolve(override);
  return join(homedir(), ".eevee");
}

export function dataDirLayout(root: string): DataDirLayout {
  const resolved = resolve(root);
  return {
    root: resolved,
    authFile: join(resolved, AUTH_FILE),
    modelsFile: join(resolved, MODELS_FILE),
    modelsStoreFile: join(resolved, MODELS_STORE_FILE),
    engineDb: join(resolved, ENGINE_DB_FILE),
    pidFile: join(resolved, "engine.pid"),
    stateFile: join(resolved, ENGINE_STATE_FILE),
    engineStopFile: join(resolved, "engine.stop"),
    daemonLogFile: join(resolved, "daemon.log"),
    projectsDir: join(resolved, "projects"),
    trashDir: join(resolved, "trash"),
  };
}

export function projectPaths(layout: DataDirLayout, storageId: string): ProjectPaths {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(storageId) || storageId.endsWith(".")) {
    throw new Error("Invalid project storage ID");
  }
  const dir = join(layout.projectsDir, storageId);
  return {
    dir,
    sessionDb: join(dir, PROJECT_DB_FILE),
    memoryDb: join(dir, MEMORY_DB_FILE),
    logsDir: join(dir, "logs"),
  };
}

function projectDirectoryExists(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory()) throw new Error(`Invalid project storage directory: ${dir}`);
  return true;
}

function checkProjectOwner(dir: string, storageId: string, allowMissing: boolean): boolean {
  const owner = join(dir, ".owner");
  const stat = lstatSync(owner, { throwIfNoEntry: false });
  if (stat === undefined && allowMissing) return false;
  if (!stat?.isFile() || readFileSync(owner, "utf8") !== storageId) {
    throw new Error(`Project storage ownership mismatch: ${dir}`);
  }
  return true;
}

export function prepareProjectDirectory(
  layout: DataDirLayout,
  storageId: string,
  mode: "create" | "open" | "legacy",
): ProjectPaths {
  const paths = projectPaths(layout, storageId);
  if (mode === "create" || !projectDirectoryExists(paths.dir)) {
    mkdirSync(paths.dir);
  } else if (checkProjectOwner(paths.dir, storageId, mode === "legacy")) {
    return paths;
  }
  writeFileSync(join(paths.dir, ".owner"), storageId, { flag: "wx" });
  return paths;
}

export async function trashProjectDirectory(
  layout: DataDirLayout,
  { id, storageId, deletingAt }: ProjectDeletion,
): Promise<string | undefined> {
  if (!Number.isSafeInteger(deletingAt)) throw new Error("Invalid project deletion timestamp");
  const { dir } = projectPaths(layout, storageId);
  if (!projectDirectoryExists(dir)) return undefined;
  checkProjectOwner(dir, storageId, storageId === id);
  await mkdir(layout.trashDir, { recursive: true });
  const destination = join(layout.trashDir, `${storageId}-${deletingAt}`);
  await rename(dir, destination);
  return destination;
}

export async function removeTrash(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
    () => undefined,
  );
}
