import { spawn } from "node:child_process";
import { mkdir, open, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  dataDirLayout,
  type EngineRuntimeState,
  isProcessAlive,
  readEnginePid,
  readEngineState,
  resolveDataDir,
  startForegroundEngine,
} from "@eevee/engine";
import { EeveeClient } from "@eevee/protocol/client";
import { recordCrash, takeCrashNotices } from "./crashes.ts";

export function showCrashNotices(env: NodeJS.ProcessEnv): void {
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

function openBrowser(url: string): void {
  const [command, ...args] =
    process.platform === "win32"
      ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
      : [process.platform === "darwin" ? "open" : "xdg-open", url];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => undefined);
  child.unref();
}

export async function getEngineStatus(
  env: NodeJS.ProcessEnv,
): Promise<EngineRuntimeState | undefined> {
  const layout = dataDirLayout(resolveDataDir(env));
  const pid = await readEnginePid(layout.pidFile);
  if (pid === undefined || !isProcessAlive(pid)) return undefined;
  const state = await readEngineState(layout.stateFile);
  if (state?.pid !== pid) return undefined;
  try {
    const health = await new EeveeClient({ baseUrl: state.url }).health(AbortSignal.timeout(500));
    return health.ok && health.pid === pid ? state : undefined;
  } catch {
    return undefined;
  }
}

export async function runForegroundEngine(env: NodeJS.ProcessEnv, port: number): Promise<void> {
  const background = env.EEVEE_BACKGROUND === "1";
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
  const shutdown = () => stop.resolve();
  try {
    const handle = await startForegroundEngine({
      env,
      port,
      onShutdown: () => stop.resolve(),
      onRecoveryError: (error) => console.error("Project recovery failed:", error),
    });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    console.log(`Eevee is running at ${handle.url} (pid ${handle.state.pid})`);
    if (!background) {
      showCrashNotices(env);
      openBrowser(handle.url);
    }
    await stop.promise;
    await handle.close();
  } finally {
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
): Promise<void> {
  const layout = dataDirLayout(resolveDataDir(env));
  let state = await getEngineStatus(env);
  if (state === undefined) {
    await mkdir(layout.root, { recursive: true });
    const log = await open(layout.daemonLogFile, "a", 0o600);
    const child = (() => {
      try {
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
        void log.close();
      }
    })();
    let spawnError: Error | undefined;
    child.on("error", (error) => {
      spawnError = error;
    });
    child.unref();
    const deadline = Date.now() + 15_000;
    do {
      await delay(100);
      state = await getEngineStatus(env);
      if (spawnError) throw spawnError;
      if (state) break;
      if (child.exitCode !== null || child.signalCode !== null) {
        const pid = await readEnginePid(layout.pidFile);
        if (pid === undefined || !isProcessAlive(pid)) break;
      }
    } while (Date.now() < deadline);
    if (!state) throw new Error(`Eevee did not start; see ${layout.daemonLogFile}`);
  }
  console.log(`Eevee is running at ${state.url} (pid ${state.pid})`);
  showCrashNotices(env);
  openBrowser(state.url);
}

export async function stopEngine(env: NodeJS.ProcessEnv): Promise<void> {
  const layout = dataDirLayout(resolveDataDir(env));
  const pid = await readEnginePid(layout.pidFile);
  if (pid === undefined || !isProcessAlive(pid)) {
    console.log("Eevee is already stopped");
    return;
  }
  await writeFile(layout.engineStopFile, String(pid), { mode: 0o600 });
  const deadline = Date.now() + 15_000;
  while ((await readEnginePid(layout.pidFile)) === pid && isProcessAlive(pid)) {
    if (Date.now() >= deadline) throw new Error(`Timed out stopping Eevee (pid ${pid})`);
    await delay(100);
  }
  console.log("Stopped Eevee");
}
