import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorCode, isEnoent, isProcessAlive } from "./guards.ts";

const RETRY_DELAY_MS = 25;
const MAX_WAIT_MS = 10_000;
const inProcessQueues = new Map<string, Promise<void>>();

function isContention(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === "EEXIST" || code === "ENOTEMPTY" || (code === "EPERM" && process.platform === "win32")
  );
}

async function releaseLock(path: string, owner: string) {
  await rmdir(join(path, owner));
  await rmdir(path);
}

async function reapAbandonedLock(path: string) {
  try {
    const owners = await readdir(path);
    if (!owners.length) return await rmdir(path);
    const owner = owners[0];
    if (!owner || owners.length !== 1) return;
    const pid = Number(/^(\d+)-[\da-f-]{36}$/.exec(owner)?.[1]);
    if (pid > 0 && pid <= 0x7fffffff && !isProcessAlive(pid)) await releaseLock(path, owner);
  } catch (error) {
    if (!isEnoent(error) && !isContention(error)) throw error;
  }
}

async function acquireLockDir(lockPath: string, signal?: AbortSignal) {
  const deadline = Date.now() + MAX_WAIT_MS;
  const owner = `${process.pid}-${randomUUID()}`;
  const candidate = `${lockPath}.${owner}`;
  // POSIX rename replaces an empty directory, so the candidate must already contain its owner.
  await mkdir(join(candidate, owner), { recursive: true, mode: 0o700 });
  try {
    for (;;) {
      signal?.throwIfAborted();
      try {
        await rename(candidate, lockPath);
        return owner;
      } catch (error) {
        if (!isContention(error)) throw error;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for file lock: ${lockPath}`);
      await reapAbandonedLock(lockPath);
      await waitForPrevious(delay(RETRY_DELAY_MS), signal);
    }
  } catch (error) {
    await rm(candidate, { recursive: true, force: true });
    throw error;
  }
}

function waitForPrevious(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

export async function withFileLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const lockPath = `${filePath}.lock`;
  const previous = inProcessQueues.get(filePath) ?? Promise.resolve();
  const { promise: current, resolve: releaseQueue } = Promise.withResolvers<void>();
  const queueTail = previous.then(() => current);
  inProcessQueues.set(filePath, queueTail);

  try {
    await waitForPrevious(previous, signal);
    const owner = await acquireLockDir(lockPath, signal);
    try {
      return await fn();
    } finally {
      await releaseLock(lockPath, owner).catch(() => {});
    }
  } finally {
    releaseQueue();
    void queueTail.then(() => {
      if (inProcessQueues.get(filePath) === queueTail) {
        inProcessQueues.delete(filePath);
      }
    });
  }
}

export async function writeFileAtomic(
  filePath: string,
  content: string,
  mode?: number,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(
    tempPath,
    content,
    mode === undefined ? { encoding: "utf8" } : { encoding: "utf8", mode },
  );
  try {
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}
