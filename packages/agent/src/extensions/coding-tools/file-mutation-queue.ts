import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const tails = new Map<string, Promise<unknown>>();

function resolvedFile(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(resolvedFile(parent), basename(path));
  }
}

export async function withFileMutationQueue<T>(path: string, fn: () => T | Promise<T>): Promise<T> {
  const canonical = resolvedFile(resolve(path));
  const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
  const previous = tails.get(key) ?? Promise.resolve();
  const result = previous.then(fn, fn);
  tails.set(key, result);
  try {
    return await result;
  } finally {
    if (tails.get(key) === result) tails.delete(key);
  }
}
