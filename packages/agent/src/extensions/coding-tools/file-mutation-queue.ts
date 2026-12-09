import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const tails = new Map<string, Promise<unknown>>();
let enqueueTail: Promise<unknown> = Promise.resolve();

async function resolvedFile(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await resolvedFile(parent), basename(path));
  }
}

export async function withFileMutationQueue<T>(path: string, fn: () => T | Promise<T>): Promise<T> {
  const resolved = resolve(path);
  const enqueued = enqueueTail.then(async () => {
    const canonical = await resolvedFile(resolved);
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    const previous = tails.get(key) ?? Promise.resolve();
    const result = previous.then(fn, fn);
    tails.set(key, result);
    return { key, result };
  });
  enqueueTail = enqueued.then(
    () => undefined,
    () => undefined,
  );
  const { key, result } = await enqueued;
  try {
    return await result;
  } finally {
    if (tails.get(key) === result) tails.delete(key);
  }
}
