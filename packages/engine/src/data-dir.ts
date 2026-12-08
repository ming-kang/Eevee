import { homedir } from "node:os";
import { join, resolve } from "node:path";

const AUTH_FILE = "auth.json";
const MODELS_FILE = "models.json";
const MODELS_STORE_FILE = "models-store.json";

export const ENGINE_DB_FILE = "engine.sqlite";
export const PROJECT_DB_FILE = "session.sqlite";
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
};

export type ProjectPaths = {
  readonly dir: string;
  readonly sessionDb: string;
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
  };
}

export function projectPaths(layout: DataDirLayout, projectId: string): ProjectPaths {
  const dir = join(layout.projectsDir, projectId);
  return {
    dir,
    sessionDb: join(dir, PROJECT_DB_FILE),
    logsDir: join(dir, "logs"),
  };
}
