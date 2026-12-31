import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProjectId } from "@eevee/protocol";

const AUTH_FILE = "auth.json";
const MODELS_FILE = "models.json";
const MODELS_STORE_FILE = "models-store.json";

const ENGINE_DB_FILE = "engine.sqlite";
export const PROJECT_DB_FILE = "session.sqlite";
const INDEX_DB_FILE = "router-index.sqlite";
const SIDECARS = ["-wal", "-shm", "-journal"];
const MANAGED_DIRECTORIES = ["logs", "assets", "blobs"];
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
  readonly workDir: string;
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
    workDir: join(dir, "work"),
    sessionDb: join(dir, PROJECT_DB_FILE),
    routerIndex: join(dir, INDEX_DB_FILE),
    logsDir: join(dir, "logs"),
  };
}

export function projectDirectoryExists(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) return false;
  if (!stat.isDirectory()) throw new Error(`Invalid project storage directory: ${dir}`);
  return true;
}

function regularFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Invalid storage file: ${path}`);
  return true;
}

export function databaseExists(path: string): boolean {
  const exists = regularFile(path);
  for (const suffix of SIDECARS) {
    if (regularFile(path + suffix) && !exists) throw new Error(`Missing database: ${path}`);
  }
  return exists;
}

export function catalogExists(path: string): boolean {
  const layout = dataDirLayout(dirname(path));
  if (basename(path) !== ENGINE_DB_FILE) return databaseExists(path);
  const projects = projectDirectoryExists(layout.projectsDir);
  if (databaseExists(layout.engineDb)) return true;
  const trash = projectDirectoryExists(layout.trashDir);
  if (projects || trash) {
    const entries = [
      ...(projects ? readdirSync(layout.projectsDir) : []),
      ...(trash ? readdirSync(layout.trashDir) : []),
    ];
    throw new Error(
      `Missing ${layout.engineDb}; restore the catalog before opening this home. Found: ${JSON.stringify(entries)}`,
    );
  }
  return false;
}

export const OWNER_FILE = ".eevee-project";

const projectFiles = new Set([
  OWNER_FILE,
  "work",
  ...MANAGED_DIRECTORIES,
  ...[INDEX_DB_FILE, PROJECT_DB_FILE].flatMap((name) => [
    name,
    ...SIDECARS.map((suffix) => name + suffix),
  ]),
]);

export function projectContents(dir: string): string[] {
  const contents = readdirSync(dir);
  for (const name of contents) {
    if (!projectFiles.has(name)) throw new Error(`Unknown project file: ${join(dir, name)}`);
  }
  return contents;
}

export function createProjectDirectory(layout: DataDirLayout, id: ProjectId): void {
  const { dir, workDir } = projectPaths(layout, id);
  projectDirectoryExists(layout.projectsDir);
  mkdirSync(dir);
  writeFileSync(join(dir, OWNER_FILE), id, { flag: "wx" });
  mkdirSync(workDir);
}

export function verifyProjectDirectory(dir: string, id: string): void {
  const owner = join(dir, OWNER_FILE);
  if (!projectDirectoryExists(dir) || !regularFile(owner) || readFileSync(owner, "utf8") !== id) {
    throw new Error(`Project directory ownership mismatch: ${dir}`);
  }
  for (const name of MANAGED_DIRECTORIES) projectDirectoryExists(join(dir, name));
  databaseExists(join(dir, INDEX_DB_FILE));
}

export function prepareProjectDirectory(layout: DataDirLayout, id: string): ProjectPaths {
  const paths = projectPaths(layout, id);
  projectDirectoryExists(layout.projectsDir);
  verifyProjectDirectory(paths.dir, id);
  if (!projectDirectoryExists(paths.workDir))
    throw new Error(`Missing project work directory: ${paths.workDir}`);
  return paths;
}

export function checkSession(dir: string, id: ProjectId, initialized: boolean): boolean {
  const path = join(dir, PROJECT_DB_FILE);
  if (!databaseExists(path)) {
    if (initialized) throw new Error(`Missing project session: ${path}`);
    return false;
  }
  using db = new DatabaseSync(path, { readOnly: true });
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'eevee_session_owner'")
      .get()
  ) {
    throw new Error(`Missing project session ownership: ${path}`);
  }
  const rows = db.prepare("SELECT project_id FROM eevee_session_owner LIMIT 2").all();
  if (rows.length !== 1 || rows[0]?.project_id !== id)
    throw new Error(`Project session ownership mismatch: ${path}`);
  return true;
}

export function createSession(path: string, id: ProjectId): void {
  writeFileSync(path, "", { flag: "wx" });
  using db = new DatabaseSync(path);
  db.exec("BEGIN; CREATE TABLE eevee_session_owner(project_id TEXT PRIMARY KEY NOT NULL)");
  db.prepare("INSERT INTO eevee_session_owner VALUES (?)").run(id);
  db.exec("COMMIT");
}
