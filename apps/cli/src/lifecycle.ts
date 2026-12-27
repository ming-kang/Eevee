import { spawn } from "node:child_process";
import { mkdir, open, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  dataDirLayout,
  ENGINE_VERSION,
  type EngineRuntimeState,
  isProcessAlive,
  readEnginePid,
  readEngineState,
  resolveDataDir,
} from "@eevee/engine/runtime";
import { API_PREFIX } from "@eevee/protocol";
import { resolveDefaultPort } from "./args.ts";
import { recordCrash, takeCrashNotices } from "./crashes.ts";

const REQUIRED_NODE_MAJOR = 26;
export const REQUIRED_NODE_VERSION = `>=${REQUIRED_NODE_MAJOR}.0.0`;

export function meetsNodeRequirement(version: string): boolean {
  const match = /^v?(\d+)/.exec(version.trim());
  return Number(match?.[1]) >= REQUIRED_NODE_MAJOR;
}

export function warnUnsupportedNode(): void {
  if (!meetsNodeRequirement(process.version)) {
    console.warn(`Eevee requires Node.js ${REQUIRED_NODE_VERSION}; found ${process.version}.`);
  }
}

export function portFromUrl(url: string): number | undefined {
  try {
    const parsed = new URL(url);
    if (!parsed.port) return undefined;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

function showCrashNotices(env: NodeJS.ProcessEnv): void {
  try {
    const layout = dataDirLayout(resolveDataDir(env));
    for (const crash of takeCrashNotices(layout.root)) {
      console.warn(
        `Eevee daemon crashed at ${new Date(crash.at).toISOString()} (pid ${crash.pid}, ${crash.kind}); see ${layout.daemonLogFile}`,
      );
    }
  } catch {
    console.warn("Could not read the Eevee daemon crash log");
  }
}

export function openBrowser(url: string): void {
  const [command, ...args] =
    process.platform === "win32"
      ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
      : [process.platform === "darwin" ? "open" : "xdg-open", url];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => undefined);
  child.unref();
}

export type RunningEngine = EngineRuntimeState & { readonly version: string };

export async function getEngineStatus(env: NodeJS.ProcessEnv): Promise<RunningEngine | undefined> {
  const layout = dataDirLayout(resolveDataDir(env));
  const pid = await readEnginePid(layout.pidFile);
  if (pid === undefined || !isProcessAlive(pid)) return undefined;
  const state = await readEngineState(layout.stateFile);
  if (state?.pid !== pid) return undefined;
  try {
    const response = await fetch(`${state.url}${API_PREFIX}/health`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(500),
    });
    if (!response.ok) return undefined;
    const health = (await response.json()) as Record<string, unknown>;
    return health.ok === true && health.pid === pid
      ? { ...state, version: String(health.engineVersion) }
      : undefined;
  } catch {
    return undefined;
  }
}

type EngineStatusReport = {
  readonly running: boolean;
  readonly version: string;
  readonly dataDir: string;
  readonly pid?: number;
  readonly url?: string;
  readonly port?: number;
};

async function buildStatusReport(
  env: NodeJS.ProcessEnv,
  getStatus: typeof getEngineStatus = getEngineStatus,
): Promise<EngineStatusReport> {
  const dataDir = dataDirLayout(resolveDataDir(env)).root;
  const state = await getStatus(env);
  if (!state) {
    return {
      running: false,
      version: ENGINE_VERSION,
      dataDir,
    };
  }
  const port = portFromUrl(state.url);
  return {
    running: true,
    version: state.version,
    dataDir,
    pid: state.pid,
    url: state.url,
    ...(port !== undefined ? { port } : {}),
  };
}

export async function printEngineStatus(
  env: NodeJS.ProcessEnv,
  options: {
    readonly json?: boolean;
    readonly getStatus?: typeof getEngineStatus;
  } = {},
): Promise<EngineStatusReport> {
  const report = await buildStatusReport(env, options.getStatus);
  if (options.json) {
    console.log(JSON.stringify(report));
    return report;
  }
  showCrashNotices(env);
  if (report.running) {
    console.log(`Eevee is running at ${report.url} (pid ${report.pid})`);
  } else {
    console.log("Eevee is stopped");
  }
  console.log(`Version: ${report.version}`);
  console.log(`Data dir: ${report.dataDir}`);
  return report;
}

type StartOptions = {
  readonly open?: boolean;
  readonly openBrowser?: (url: string) => void;
};

export function extractStartupFailureDetail(logChunk: string): string | undefined {
  const lines = logChunk
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;
  const nonFrames = lines.filter((line) => !line.startsWith("at "));
  const detail = nonFrames.at(-1) ?? lines[0];
  return detail && detail.length > 240 ? `${detail.slice(0, 237)}...` : detail;
}

async function readAppendedLog(filePath: string, offset: number): Promise<string> {
  try {
    const handle = await open(filePath, "r");
    try {
      const { size } = await handle.stat();
      const start = size >= offset ? offset : 0;
      const length = Math.min(size - start, 8192);
      if (length <= 0) return "";
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

export async function runForegroundEngine(
  env: NodeJS.ProcessEnv,
  port: number,
  options: StartOptions & { entry?: string } = {},
): Promise<void> {
  const background = env.EEVEE_BACKGROUND === "1";
  const openUrl = options.openBrowser ?? openBrowser;
  const { root } = dataDirLayout(resolveDataDir(env));
  const stop = Promise.withResolvers<void>();
  const fatal = (kind: "uncaughtException" | "unhandledRejection") => {
    try {
      recordCrash(root, kind);
    } catch {
      console.error("Could not record the Eevee daemon crash");
    }
    console.error(`Eevee daemon terminated: ${kind}`);
    process.exit(1);
  };
  const onException = () => fatal("uncaughtException");
  const onRejection = () => fatal("unhandledRejection");
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  const unpin = (await import("./retention.ts")).pinEngineVersion();
  const shutdown = () => stop.resolve();
  try {
    const { startForegroundEngine } = await import("@eevee/engine");
    const handle = await startForegroundEngine({
      env,
      port,
      autoRefreshModels: !env.PI_OFFLINE,
      onShutdown: () => stop.resolve(),
    });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    if (!background) {
      console.log(`Eevee is running at ${handle.url} (pid ${handle.state.pid})`);
      showCrashNotices(env);
      if (options.open !== false) openUrl(handle.url);
    }
    const stopUpdates = options.entry
      ? (await import("./update.ts")).startAutomaticUpdates(options.entry, env)
      : undefined;
    await stop.promise;
    stopUpdates?.();
    await handle.close();
  } finally {
    unpin();
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    process.off("uncaughtException", onException);
    process.off("unhandledRejection", onRejection);
  }
}

export async function startEngine(
  entry: string,
  env: NodeJS.ProcessEnv,
  port: number,
  options: StartOptions = {},
): Promise<EngineRuntimeState> {
  const openUrl = options.openBrowser ?? openBrowser;
  const layout = dataDirLayout(resolveDataDir(env));
  let state = await getEngineStatus(env);
  const alreadyRunning = state !== undefined;
  if (state === undefined) {
    await mkdir(layout.root, { recursive: true });
    const log = await open(layout.daemonLogFile, "a", 0o600);
    let logOffset = 0;
    const child = await (async () => {
      try {
        logOffset = (await log.stat()).size;
        return spawn(
          process.execPath,
          [...process.execArgv, entry, "start", "--foreground", "--port", String(port)],
          {
            env: { ...process.env, ...env, EEVEE_BACKGROUND: "1" },
            detached: true,
            stdio: ["ignore", log.fd, log.fd],
            windowsHide: true,
          },
        );
      } finally {
        await log.close();
      }
    })();
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
    });
    child.unref();
    const deadline = Date.now() + 15_000;
    let pollMs = 20;
    do {
      await delay(pollMs);
      pollMs = Math.min(100, pollMs * 2);
      state = await getEngineStatus(env);
      if (spawnError) throw spawnError;
      if (state) break;
      if (child.exitCode !== null || child.signalCode !== null) {
        const pid = await readEnginePid(layout.pidFile);
        if (pid === undefined || !isProcessAlive(pid)) break;
      }
    } while (Date.now() < deadline);
    if (!state) {
      const detail = extractStartupFailureDetail(
        await readAppendedLog(layout.daemonLogFile, logOffset),
      );
      throw new Error(
        detail
          ? `Eevee did not start: ${detail} (see ${layout.daemonLogFile})`
          : `Eevee did not start; see ${layout.daemonLogFile}`,
      );
    }
  }
  console.log(
    `Eevee is ${alreadyRunning ? "already " : ""}running at ${state.url} (pid ${state.pid})`,
  );
  showCrashNotices(env);
  if (options.open !== false) openUrl(state.url);
  return state;
}

export async function stopEngine(env: NodeJS.ProcessEnv): Promise<boolean> {
  const layout = dataDirLayout(resolveDataDir(env));
  const pid = await readEnginePid(layout.pidFile);
  if (pid === undefined || !isProcessAlive(pid)) {
    console.log("Eevee is already stopped");
    return false;
  }
  await writeFile(layout.engineStopFile, String(pid), { mode: 0o600 });
  const deadline = Date.now() + 15_000;
  let pollMs = 20;
  while ((await readEnginePid(layout.pidFile)) === pid && isProcessAlive(pid)) {
    if (Date.now() >= deadline) throw new Error(`Timed out stopping Eevee (pid ${pid})`);
    await delay(pollMs);
    pollMs = Math.min(100, pollMs * 2);
  }
  console.log("Stopped Eevee");
  return true;
}

type RestartOptions = {
  readonly port?: number;
  readonly open?: boolean;
  readonly openBrowser?: (url: string) => void;
  readonly getStatus?: (env: NodeJS.ProcessEnv) => Promise<EngineRuntimeState | undefined>;
  readonly stop?: typeof stopEngine;
  readonly start?: typeof startEngine;
};

export async function restartEngine(
  entry: string,
  env: NodeJS.ProcessEnv,
  options: RestartOptions = {},
): Promise<EngineRuntimeState> {
  const getStatus = options.getStatus ?? getEngineStatus;
  const stop = options.stop ?? stopEngine;
  const start = options.start ?? startEngine;
  const previous = await getStatus(env);
  const targetPort =
    options.port ?? (previous ? portFromUrl(previous.url) : undefined) ?? resolveDefaultPort(env);
  if (previous !== undefined) {
    await stop(env);
  } else {
    const layout = dataDirLayout(resolveDataDir(env));
    const pid = await readEnginePid(layout.pidFile);
    if (pid !== undefined && isProcessAlive(pid)) {
      await stop(env);
    }
  }
  return start(entry, env, targetPort, {
    open: options.open === true,
    openBrowser: options.openBrowser,
  });
}

type OpenOptions = {
  readonly port?: number;
  readonly openBrowser?: (url: string) => void;
  readonly getStatus?: (env: NodeJS.ProcessEnv) => Promise<EngineRuntimeState | undefined>;
  readonly start?: typeof startEngine;
};

export async function openEngine(
  entry: string,
  env: NodeJS.ProcessEnv,
  options: OpenOptions = {},
): Promise<EngineRuntimeState> {
  const getStatus = options.getStatus ?? getEngineStatus;
  const start = options.start ?? startEngine;
  const openUrl = options.openBrowser ?? openBrowser;
  const state = await getStatus(env);
  if (state !== undefined) {
    console.log(`Opening ${state.url}`);
    openUrl(state.url);
    return state;
  }
  const targetPort = options.port ?? resolveDefaultPort(env);
  return start(entry, env, targetPort, {
    open: true,
    openBrowser: options.openBrowser,
  });
}
