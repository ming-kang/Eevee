import { spawn } from "node:child_process";
import { mkdir, open, rm, stat } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { EeveeClient } from "@eevee/protocol/client";
import { readAuthToken, readEngineState, removeEngineState } from "./auth.ts";
import { type DataDirLayout, dataDirLayout, resolveDataDir } from "./data-dir.ts";
import { acquireProcessLock, isProcessAlive } from "./process-lock.ts";
import { DEFAULT_ENGINE_PORT } from "./server.ts";
import {
  readPidStateFile,
  removePidStateFile,
  writeJsonAtomic,
  writePidStateFile,
} from "./state-file.ts";

export type SupervisorRuntimeState = {
  readonly pid: number;
  readonly enginePid?: number;
  readonly port: number;
  readonly startedAt: number;
  readonly restartCount: number;
  readonly stopping: boolean;
};

export type DaemonStatus = {
  readonly status: "running" | "starting" | "restarting" | "stopping" | "stopped";
  readonly supervisorPid?: number;
  readonly enginePid?: number;
  readonly url?: string;
  readonly restartCount: number;
  readonly startedAt?: number;
  readonly engineStartedAt?: number;
};

export type DaemonControlOptions = {
  readonly dataDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
};

export type StartDaemonOptions = DaemonControlOptions & {
  readonly cliEntry: string;
  readonly port?: number;
};

export type DaemonStartResult = DaemonStatus & {
  readonly outcome: "started" | "already_running";
};

export type DaemonStopResult = {
  readonly outcome: "stopped" | "already_stopped";
};

function isSupervisorState(value: unknown): value is SupervisorRuntimeState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.pid === "number" &&
    Number.isInteger(candidate.pid) &&
    candidate.pid > 0 &&
    (candidate.enginePid === undefined ||
      (typeof candidate.enginePid === "number" &&
        Number.isInteger(candidate.enginePid) &&
        candidate.enginePid > 0)) &&
    typeof candidate.port === "number" &&
    Number.isInteger(candidate.port) &&
    candidate.port >= 0 &&
    candidate.port <= 65535 &&
    typeof candidate.startedAt === "number" &&
    typeof candidate.restartCount === "number" &&
    Number.isInteger(candidate.restartCount) &&
    candidate.restartCount >= 0 &&
    typeof candidate.stopping === "boolean"
  );
}

export function readSupervisorState(
  stateFile: string,
): Promise<SupervisorRuntimeState | undefined> {
  return readPidStateFile(stateFile, isSupervisorState);
}

export function writeSupervisorState(
  stateFile: string,
  state: SupervisorRuntimeState,
): Promise<void> {
  return writePidStateFile(stateFile, state);
}

export function removeSupervisorState(stateFile: string, expectedPid?: number): Promise<void> {
  return removePidStateFile(stateFile, isSupervisorState, expectedPid);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function daemonLayout(options: DaemonControlOptions): DataDirLayout {
  return dataDirLayout(options.dataDir ?? resolveDataDir(options.env));
}

async function healthyEngine(
  layout: DataDirLayout,
): Promise<{ readonly pid: number; readonly url: string; readonly startedAt: number } | undefined> {
  const state = await readEngineState(layout.stateFile);
  if (state === undefined || !isProcessAlive(state.pid)) return undefined;
  const token = await readAuthToken(layout.tokenFile);
  if (token === undefined) return undefined;
  try {
    const client = new EeveeClient({ baseUrl: state.url, token });
    const health = await client.health(AbortSignal.timeout(500));
    if (!health.ok || health.pid !== state.pid) return undefined;
    return { pid: state.pid, url: state.url, startedAt: state.startedAt };
  } catch {
    return undefined;
  }
}

type DaemonInspection = {
  readonly status: DaemonStatus;
  readonly supervisor: SupervisorRuntimeState | undefined;
};

async function inspectDaemonStatus(layout: DataDirLayout): Promise<DaemonInspection> {
  const supervisor = await readSupervisorState(layout.supervisorStateFile);
  const supervisorAlive = supervisor !== undefined && isProcessAlive(supervisor.pid);
  const healthy = await healthyEngine(layout);
  if (supervisorAlive && supervisor.stopping) {
    return {
      supervisor,
      status: {
        status: "stopping",
        supervisorPid: supervisor.pid,
        ...(supervisor.enginePid === undefined ? {} : { enginePid: supervisor.enginePid }),
        restartCount: supervisor.restartCount,
        startedAt: supervisor.startedAt,
      },
    };
  }
  if (healthy !== undefined && (!supervisorAlive || supervisor.enginePid === healthy.pid)) {
    return {
      supervisor,
      status: {
        status: "running",
        ...(supervisorAlive ? { supervisorPid: supervisor.pid } : {}),
        enginePid: healthy.pid,
        url: healthy.url,
        restartCount: supervisorAlive ? supervisor.restartCount : 0,
        ...(supervisorAlive ? { startedAt: supervisor.startedAt } : {}),
        engineStartedAt: healthy.startedAt,
      },
    };
  }
  if (supervisorAlive) {
    return {
      supervisor,
      status: {
        status: supervisor.restartCount > 0 ? "restarting" : "starting",
        supervisorPid: supervisor.pid,
        ...(supervisor.enginePid === undefined ? {} : { enginePid: supervisor.enginePid }),
        restartCount: supervisor.restartCount,
        startedAt: supervisor.startedAt,
      },
    };
  }
  return {
    supervisor,
    status: { status: "stopped", restartCount: 0 },
  };
}

export async function getDaemonStatus(options: DaemonControlOptions = {}): Promise<DaemonStatus> {
  const layout = daemonLayout(options);
  return (await inspectDaemonStatus(layout)).status;
}

export async function startDaemon(options: StartDaemonOptions): Promise<DaemonStartResult> {
  const layout = daemonLayout(options);
  const port = options.port ?? DEFAULT_ENGINE_PORT;
  const timeoutMs = options.timeoutMs ?? 20_000;
  await mkdir(layout.root, { recursive: true });
  const startLock = await acquireProcessLock(layout.startLockFile, { timeoutMs });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const { status: initial, supervisor: previousSupervisor } = await inspectDaemonStatus(layout);
    if (initial.status === "stopping") {
      throw new Error("Eevee engine is stopping; retry after it stops");
    }
    if (initial.status === "running") {
      const wasSupervised =
        previousSupervisor !== undefined && !isProcessAlive(previousSupervisor.pid);
      if (initial.supervisorPid !== undefined || !wasSupervised) {
        return { ...initial, outcome: "already_running" };
      }
      if (previousSupervisor !== undefined) {
        await stopVerifiedOrphanEngine(layout, timeoutMs);
        await removeSupervisorState(layout.supervisorStateFile, previousSupervisor.pid);
      }
    }

    let supervisorPid: number;
    if (initial.supervisorPid !== undefined) {
      supervisorPid = initial.supervisorPid;
    } else {
      if (previousSupervisor !== undefined && !isProcessAlive(previousSupervisor.pid)) {
        await removeSupervisorState(layout.supervisorStateFile, previousSupervisor.pid);
      }
      const previousEngine = await readEngineState(layout.stateFile);
      if (previousEngine !== undefined && !isProcessAlive(previousEngine.pid)) {
        await removeEngineState(layout.stateFile, previousEngine.pid);
      }
      if (port > 0) {
        await ensurePortAvailableOrReclaimOrphan(layout, port, timeoutMs);
      }
      await rm(layout.supervisorStopFile, { force: true });
      await rm(layout.engineStopFile, { force: true });

      const log = await open(layout.daemonLogFile, "a", 0o600);
      try {
        child = spawn(
          process.execPath,
          [...process.execArgv, resolve(options.cliEntry), "__supervisor", "--port", String(port)],
          {
            cwd: layout.root,
            env: { ...process.env, ...options.env, EEVEE_HOME: layout.root },
            detached: true,
            stdio: ["ignore", log.fd, log.fd],
            windowsHide: true,
          },
        );
      } finally {
        await log.close();
      }
      if (child.pid === undefined) throw new Error("Failed to start Eevee supervisor process");
      supervisorPid = child.pid;
      child.unref();
    }

    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (child !== undefined && child.exitCode !== null) {
        throw new Error(
          `Eevee supervisor exited with code ${child.exitCode}; see ${layout.daemonLogFile}`,
        );
      }
      const status = await getDaemonStatus(options);
      if (status.status === "running" && status.supervisorPid === supervisorPid) {
        return {
          ...status,
          outcome: initial.supervisorPid === undefined ? "started" : "already_running",
        };
      }
      if (Date.now() >= deadline) {
        if (child !== undefined) {
          await writeJsonAtomic(layout.supervisorStopFile, { requestedAt: Date.now() }).catch(
            () => undefined,
          );
        }
        throw new Error(`Timed out waiting for Eevee engine; see ${layout.daemonLogFile}`);
      }
      await delay(40);
    }
  } finally {
    await startLock.release();
  }
}

async function isPortFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolvePort) => {
    const probe = createServer();
    probe.once("error", () => {
      resolvePort(false);
    });
    probe.listen(port, "127.0.0.1", () => {
      probe.close(() => resolvePort(true));
    });
  });
}

async function ensurePortAvailableOrReclaimOrphan(
  layout: DataDirLayout,
  port: number,
  timeoutMs: number,
): Promise<void> {
  if (await isPortFree(port)) return;
  const token = await readAuthToken(layout.tokenFile);
  if (token !== undefined) {
    const url = `http://127.0.0.1:${port}`;
    try {
      const client = new EeveeClient({ baseUrl: url, token });
      const health = await client.health(AbortSignal.timeout(500));
      if (health.ok && typeof health.pid === "number" && health.pid > 0) {
        await writeJsonAtomic(layout.engineStopFile, {
          pid: health.pid,
          requestedAt: Date.now(),
        });
        if (await waitForProcessExit(health.pid, timeoutMs)) {
          await removeEngineState(layout.stateFile, health.pid).catch(() => undefined);
          await rm(layout.engineStopFile, { force: true }).catch(() => undefined);
          if (await isPortFree(port)) return;
        }
      }
    } catch {}
  }
  throw new Error(`Port ${port} on 127.0.0.1 is already in use`);
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(40);
  }
  return true;
}

async function stopVerifiedOrphanEngine(layout: DataDirLayout, timeoutMs: number): Promise<void> {
  const engine = await readEngineState(layout.stateFile);
  if (engine === undefined || !isProcessAlive(engine.pid)) return;
  const healthy = await healthyEngine(layout);
  if (healthy === undefined || healthy.pid !== engine.pid) {
    throw new Error(
      `Cannot verify Eevee engine identity for PID ${engine.pid}; refusing to signal this process`,
    );
  }
  await writeJsonAtomic(layout.engineStopFile, {
    pid: healthy.pid,
    requestedAt: Date.now(),
  });
  if (!(await waitForProcessExit(engine.pid, timeoutMs))) {
    await rm(layout.engineStopFile, { force: true }).catch(() => undefined);
    throw new Error(
      `Eevee engine ${engine.pid} did not exit after stop request; refusing to force-kill by PID`,
    );
  }
  await rm(layout.engineStopFile, { force: true }).catch(() => undefined);
}

export async function stopDaemon(options: DaemonControlOptions = {}): Promise<DaemonStopResult> {
  const layout = daemonLayout(options);
  const timeoutMs = options.timeoutMs ?? 20_000;
  await mkdir(layout.root, { recursive: true });
  const startLock = await acquireProcessLock(layout.startLockFile, { timeoutMs });
  try {
    const supervisor = await readSupervisorState(layout.supervisorStateFile);
    const engine = await readEngineState(layout.stateFile);
    const supervisorAlive = supervisor !== undefined && isProcessAlive(supervisor.pid);
    const engineAlive = engine !== undefined && isProcessAlive(engine.pid);
    if (!supervisorAlive && !engineAlive) {
      if (supervisor !== undefined) {
        await removeSupervisorState(layout.supervisorStateFile, supervisor.pid);
      }
      if (engine !== undefined) await removeEngineState(layout.stateFile, engine.pid);
      await rm(layout.supervisorStopFile, { force: true });
      await rm(layout.engineStopFile, { force: true });
      return { outcome: "already_stopped" };
    }

    if (supervisorAlive) {
      await writeJsonAtomic(layout.supervisorStopFile, { requestedAt: Date.now() });
      const stopped = await waitForProcessExit(supervisor.pid, timeoutMs);
      if (!stopped) {
        throw new Error(
          `Timed out stopping Eevee supervisor ${supervisor.pid}; see ${layout.daemonLogFile}`,
        );
      }
    } else if (engineAlive) {
      await stopVerifiedOrphanEngine(layout, timeoutMs);
    }

    if (supervisor !== undefined) {
      await removeSupervisorState(layout.supervisorStateFile, supervisor.pid);
    }
    if (engine !== undefined) await removeEngineState(layout.stateFile, engine.pid);
    await rm(layout.supervisorStopFile, { force: true });
    await rm(layout.engineStopFile, { force: true });
    return { outcome: "stopped" };
  } finally {
    await startLock.release();
  }
}

export async function requestSupervisorStop(layout: DataDirLayout): Promise<void> {
  await writeJsonAtomic(layout.supervisorStopFile, { requestedAt: Date.now() });
}

export async function isSupervisorStopRequested(layout: DataDirLayout): Promise<boolean> {
  return pathExists(layout.supervisorStopFile);
}
