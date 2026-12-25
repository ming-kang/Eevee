import { lstatSync, mkdirSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ProjectId } from "@eevee/protocol";
import type { ProjectDeletion } from "./store.ts";

const AUTH_FILE = "auth.json";
const MODELS_FILE = "models.json";
const MODELS_STORE_FILE = "models-store.json";

const ENGINE_DB_FILE = "engine.sqlite";
const PROJECT_DB_FILE = "session.sqlite";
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

type ProjectPaths = {
  readonly dir: string;
  readonly sessionDb: string;
  readonly routerIndex: string;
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

export function projectPaths(layout: DataDirLayout, projectId: string): ProjectPaths {
  if (!ProjectId.is(projectId)) {
    throw new Error("Invalid project storage ID");
  }
  const dir = join(layout.projectsDir, projectId);
  return {
    dir,
    sessionDb: join(dir, PROJECT_DB_FILE),
    routerIndex: join(dir, "router-index.sqlite"),
    logsDir: join(dir, "logs"),
  };
}

function projectDirectoryExists(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory()) throw new Error(`Invalid project storage directory: ${dir}`);
  return true;
}

export function prepareProjectDirectory(layout: DataDirLayout, id: string): ProjectPaths {
  const paths = projectPaths(layout, id);
  mkdirSync(paths.dir, { recursive: true });
  return paths;
}

export async function trashProjectDirectory(
  layout: DataDirLayout,
  { id, deletingAt }: ProjectDeletion,
): Promise<string | undefined> {
  if (!Number.isSafeInteger(deletingAt)) throw new Error("Invalid project deletion timestamp");
  const { dir } = projectPaths(layout, id);
  if (!projectDirectoryExists(dir)) return undefined;
  await mkdir(layout.trashDir, { recursive: true });
  const destination = join(layout.trashDir, `${id}-${deletingAt}`);
  await rename(dir, destination);
  return destination;
}

export async function removeTrash(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
    () => undefined,
  );
}
