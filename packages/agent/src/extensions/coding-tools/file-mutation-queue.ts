import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const tails = new Map<string, Promise<unknown>>();

async function resolvedFile(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(await resolvedFile(parent), basename(path));
  }
}

export async function withFileMutationQueue<T>(path: string, fn: () => T | Promise<T>): Promise<T> {
  const canonical = await resolvedFile(resolve(path));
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
