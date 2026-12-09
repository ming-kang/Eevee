import { type FSWatcher, watch } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { basename } from "node:path";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import type { Report } from "@earendil-works/pi-durable";
import { logOperation, type ModelSlots } from "@eevee/core";
import type { McpTransportFactory } from "@eevee/mcp";
import { type DataDirLayout, dataDirLayout, resolveDataDir } from "./data-dir.ts";
import { Engine, type OpenProjectStorage } from "./engine.ts";
import { type EngineHttpServer, startEngineHttpServer } from "./http.ts";
import {
  claimEnginePid,
  type EngineRuntimeState,
  removeEngineState,
  writeEngineState,
} from "./runtime-state.ts";

export const DEFAULT_ENGINE_HOST = "127.0.0.1";
export const DEFAULT_ENGINE_PORT = 13300;

export type StartForegroundEngineOptions = {
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string | null;
  readonly host?: string;
  readonly port?: number;
  readonly webDistDir?: string | false;
  readonly models?: Models | (() => Models);
  readonly credentials?: CredentialStore;
  readonly openProjectStorage?: OpenProjectStorage;
  readonly createMcpTransport?: McpTransportFactory;
  readonly defaultModelSlots?: ModelSlots;
  readonly maxActiveWorkers?: number;
  readonly backgroundAfterMs?: number;
  readonly routerContextTokens?: number;
  readonly routerMemoryViewRatio?: number;
  readonly workerContextTokens?: number;
  readonly workerKeepRecentRatio?: number;
  readonly recoverProjects?: boolean;
  readonly onRecoveryError?: (error: unknown) => void;
  readonly onShutdown?: () => void;
  readonly onReport?: (projectId: string, report: Report) => void;
  readonly onPumpError?: (projectId: string, error: unknown) => void;
};

export type ForegroundEngineHandle = {
  readonly layout: DataDirLayout;
  readonly state: EngineRuntimeState;
  readonly engine: Engine;
  readonly url: string;
  readonly recovery: Promise<void>;
  close(): Promise<void>;
};

function watchEngineStopFile(layout: DataDirLayout, onShutdown: () => void): () => void {
  const stopName = basename(layout.engineStopFile);
  let stopped = false;
  let checking = false;

  const check = () => {
    if (stopped || checking) return;
    checking = true;
    void readFile(layout.engineStopFile, "utf8")
      .then((pid) => {
        if (!stopped && Number(pid) === process.pid) {
          stopped = true;
          onShutdown();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        checking = false;
      });
  };

  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(layout.root, { persistent: false }, (_eventType, filename) => {
      if (filename === null || filename === stopName) check();
    });
    watcher.on("error", () => {
      watcher?.close();
      watcher = undefined;
    });
  } catch {
    watcher = undefined;
  }

  const fallbackMs = watcher === undefined ? 250 : 5_000;
  const timer = setInterval(check, fallbackMs);
  timer.unref();
  check();
  return () => {
    stopped = true;
    clearInterval(timer);
    watcher?.close();
    watcher = undefined;
  };
}

export async function startForegroundEngine(
  options: StartForegroundEngineOptions = {},
): Promise<ForegroundEngineHandle> {
  const host = options.host ?? DEFAULT_ENGINE_HOST;
  if (host !== DEFAULT_ENGINE_HOST) {
    throw new Error(`Engine only listens on ${DEFAULT_ENGINE_HOST} (refused host "${host}")`);
  }

  const root = options.dataDir ?? resolveDataDir(options.env);
  const layout = dataDirLayout(root);
  const releasePid = await claimEnginePid(layout);
  logOperation("engine.start");
  try {
    const started = await startEngine(layout, options);
    let closed: Promise<void> | undefined;
    return { ...started, close: () => (closed ??= started.close().finally(releasePid)) };
  } catch (error) {
    logOperation("engine.start_failed");
    await releasePid();
    throw error;
  }
}

async function startEngine(
  layout: DataDirLayout,
  options: StartForegroundEngineOptions,
): Promise<ForegroundEngineHandle> {
  await rm(layout.engineStopFile, { force: true });
  const engine = await Engine.open({
    dataDir: layout.root,
    env: options.env,
    userHomeDir: options.userHomeDir,
    models: options.models,
    credentials: options.credentials,
    openProjectStorage: options.openProjectStorage,
    createMcpTransport: options.createMcpTransport,
    defaultModelSlots: options.defaultModelSlots,
    maxActiveWorkers: options.maxActiveWorkers,
    backgroundAfterMs: options.backgroundAfterMs,
    routerContextTokens: options.routerContextTokens,
    routerMemoryViewRatio: options.routerMemoryViewRatio,
    workerContextTokens: options.workerContextTokens,
    workerKeepRecentRatio: options.workerKeepRecentRatio,
    onReport: options.onReport,
    onPumpError: options.onPumpError,
  });

  const host = options.host ?? DEFAULT_ENGINE_HOST;
  let httpServer: EngineHttpServer;
  try {
    httpServer = await startEngineHttpServer(engine, {
      host,
      port: options.port ?? DEFAULT_ENGINE_PORT,
      ...(options.webDistDir === undefined ? {} : { webDistDir: options.webDistDir }),
    });
  } catch (error) {
    await engine.close().catch(() => undefined);
    throw error;
  }

  const state: EngineRuntimeState = {
    pid: process.pid,
    url: httpServer.url,
  };

  try {
    await writeEngineState(layout.stateFile, state);
  } catch (error) {
    await httpServer.close().catch(() => undefined);
    await engine.close().catch(() => undefined);
    throw error;
  }

  const stopWatching =
    options.onShutdown === undefined ? () => {} : watchEngineStopFile(layout, options.onShutdown);

  let closePromise: Promise<void> | undefined;
  const recovery =
    options.recoverProjects === false
      ? Promise.resolve()
      : engine.recoverProjects().catch((error: unknown) => {
          logOperation("engine.recovery_failed");
          options.onRecoveryError?.(error);
        });
  return {
    layout,
    state,
    engine,
    url: httpServer.url,
    recovery,
    close: () => {
      closePromise ??= (async () => {
        stopWatching();
        await httpServer.close().catch(() => undefined);
        try {
          await engine.close();
        } finally {
          await rm(layout.engineStopFile, { force: true });
          await removeEngineState(layout.stateFile);
          logOperation("engine.shutdown");
        }
      })();
      return closePromise;
    },
  };
}
