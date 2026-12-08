import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import type { DataDirLayout } from "./data-dir.ts";
import { readPidStateFile, removePidStateFile, writePidStateFile } from "./state-file.ts";

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}

function isEnoent(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

export type EngineRuntimeState = {
  readonly pid: number;
  readonly url: string;
};

function isEngineState(value: unknown): value is EngineRuntimeState {
  if (typeof value !== "object" || value === null || !("pid" in value) || !("url" in value)) {
    return false;
  }
  return (
    typeof value.pid === "number" &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.url === "string" &&
    /^http:\/\/127\.0\.0\.1:\d+$/.test(value.url)
  );
}

export function readEngineState(file: string): Promise<EngineRuntimeState | undefined> {
  return readPidStateFile(file, isEngineState);
}

export function writeEngineState(file: string, state: EngineRuntimeState): Promise<void> {
  return writePidStateFile(file, state);
}

export function removeEngineState(file: string): Promise<void> {
  return removePidStateFile(file, isEngineState, process.pid);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === "ESRCH") return false;
    throw error;
  }
}

export async function readEnginePid(file: string): Promise<number | undefined> {
  try {
    const pid = Number(await readFile(file, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
      throw new Error(`Invalid Engine PID file: ${file}`);
    }
    return pid;
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw error;
  }
}

export async function claimEnginePid(layout: DataDirLayout): Promise<() => Promise<void>> {
  await mkdir(layout.root, { recursive: true });
  const candidate = `${layout.pidFile}.${randomUUID()}`;
  await writeFile(candidate, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    for (;;) {
      try {
        await link(candidate, layout.pidFile);
        return () => rm(layout.pidFile);
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        const pid = await readEnginePid(layout.pidFile);
        if (pid === undefined) continue;
        if (isProcessAlive(pid)) throw new Error(`Eevee Engine is already running (pid ${pid})`);
        if ((await readEnginePid(layout.pidFile)) === pid)
          await rm(layout.pidFile, { force: true });
      }
    }
  } finally {
    await rm(candidate, { force: true });
  }
}
