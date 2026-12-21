import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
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

export function canInitializeSession(path: string, initialized: boolean): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    if (initialized) throw new Error(`Missing project session: ${path}`);
    return true;
  }
  if (!stat.isFile() || stat.size === 0) throw new Error(`Invalid project session: ${path}`);
  // Pi runs SQLite migrations on open, even before the Harness can inspect ownership.
  using reader = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  const schema = reader.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get();
  if (schema?.version !== CURRENT_SQLITE_SCHEMA_VERSION)
    throw new Error(`Incompatible project session: ${path}`);
  const metadata = reader
    .prepare("SELECT next_seq FROM durable_metadata WHERE singleton = 1")
    .get();
  if (typeof metadata?.next_seq !== "number" || metadata.next_seq < 1) {
    throw new Error(`Invalid project session metadata: ${path}`);
  }
  if (metadata.next_seq !== 1) return false;
  if (initialized) throw new Error(`Empty project session: ${path}`);
  return true;
}

function projectDirectoryExists(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory()) throw new Error(`Invalid project storage directory: ${dir}`);
  return true;
}

function checkProjectOwner(dir: string, id: string): void {
  const owner = join(dir, ".owner");
  const stat = lstatSync(owner, { throwIfNoEntry: false });
  if (!stat?.isFile() || readFileSync(owner, "utf8") !== id) {
    throw new Error(`Project storage ownership mismatch: ${dir}`);
  }
}

export function prepareProjectDirectory(
  layout: DataDirLayout,
  id: string,
  mode: "create" | "open",
): ProjectPaths {
  const paths = projectPaths(layout, id);
  if (mode === "create") {
    mkdirSync(paths.dir);
    writeFileSync(join(paths.dir, ".owner"), id, { flag: "wx" });
  } else {
    if (!projectDirectoryExists(paths.dir))
      throw new Error(`Missing project directory: ${paths.dir}`);
    checkProjectOwner(paths.dir, id);
  }
  return paths;
}

export async function trashProjectDirectory(
  layout: DataDirLayout,
  { id, deletingAt }: ProjectDeletion,
): Promise<string | undefined> {
  if (!Number.isSafeInteger(deletingAt)) throw new Error("Invalid project deletion timestamp");
  const { dir } = projectPaths(layout, id);
  if (!projectDirectoryExists(dir)) return undefined;
  checkProjectOwner(dir, id);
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
