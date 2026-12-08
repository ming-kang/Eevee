import { readFile, stat } from "node:fs/promises";
import { withFileLock, writeFileAtomic } from "./file-lock.ts";
import { errorMessage, isEnoent, isRecord } from "./guards.ts";
import { parseJsonc } from "./json.ts";

export type LockedJsonMapStoreOptions<T> = {
  readonly filePath: string;
  readonly validateEntry: (key: string, value: unknown) => T;
  readonly mode?: number;
  readonly invalidRootMessage?: string;
  readonly formatParseError?: (error: unknown) => Error;
  readonly wrapError?: (error: unknown) => Error;
};

type CachedMap<T> = {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly data: Record<string, T>;
};

export class LockedJsonMapStore<T> {
  readonly filePath: string;
  readonly #validateEntry: (key: string, value: unknown) => T;
  readonly #mode: number;
  readonly #invalidRootMessage: string;
  readonly #formatParseError?: (error: unknown) => Error;
  readonly #wrapError?: (error: unknown) => Error;
  #cache: CachedMap<T> | undefined;
  #inflight: Promise<Record<string, T>> | undefined;

  constructor(options: LockedJsonMapStoreOptions<T>) {
    this.filePath = options.filePath;
    this.#validateEntry = options.validateEntry;
    this.#mode = options.mode ?? 0o600;
    this.#invalidRootMessage = options.invalidRootMessage ?? "Expected a JSON object";
    this.#formatParseError = options.formatParseError;
    this.#wrapError = options.wrapError;
  }

  #parse(text: string): Record<string, T> {
    let parsed: unknown;
    try {
      parsed = parseJsonc(text);
    } catch (error) {
      throw this.#formatParseError ? this.#formatParseError(error) : error;
    }
    if (!isRecord(parsed)) {
      throw new Error(this.#invalidRootMessage);
    }
    const result: Record<string, T> = {};
    for (const [key, entry] of Object.entries(parsed)) {
      const validated = this.#validateEntry(key, entry);
      Object.defineProperty(result, key, {
        value: validated,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }

  async #readCached(): Promise<Record<string, T>> {
    if (this.#inflight !== undefined) return this.#inflight;
    const run = (async (): Promise<Record<string, T>> => {
      let info: { mtimeMs: number; ctimeMs: number; size: number };
      try {
        const s = await stat(this.filePath);
        info = { mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, size: s.size };
      } catch (error) {
        if (isEnoent(error)) {
          this.#cache = undefined;
          return {};
        }
        throw error;
      }
      const cached = this.#cache;
      if (
        cached !== undefined &&
        cached.mtimeMs === info.mtimeMs &&
        cached.ctimeMs === info.ctimeMs &&
        cached.size === info.size
      ) {
        return cached.data;
      }
      let text: string;
      try {
        text = await readFile(this.filePath, "utf8");
      } catch (error) {
        if (isEnoent(error)) {
          this.#cache = undefined;
          return {};
        }
        throw error;
      }
      let data: Record<string, T>;
      try {
        data = this.#parse(text);
      } catch (error) {
        throw this.#wrapError
          ? this.#wrapError(error)
          : error instanceof Error
            ? error
            : new Error(errorMessage(error));
      }
      this.#cache = { ...info, data };
      return data;
    })();
    this.#inflight = run;
    try {
      return await run;
    } finally {
      if (this.#inflight === run) this.#inflight = undefined;
    }
  }

  async readAll(signal?: AbortSignal): Promise<Record<string, T>> {
    signal?.throwIfAborted();
    const data = await this.#readCached();
    signal?.throwIfAborted();
    return { ...data };
  }

  async get(key: string, signal?: AbortSignal): Promise<T | undefined> {
    signal?.throwIfAborted();
    const data = await this.#readCached();
    signal?.throwIfAborted();
    return Object.hasOwn(data, key) ? data[key] : undefined;
  }

  async modify(
    key: string,
    fn: (current: T | undefined) => T | undefined | Promise<T | undefined>,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    return withFileLock(
      this.filePath,
      async () => {
        this.#cache = undefined;
        const data = await this.readAll();
        const current = Object.hasOwn(data, key) ? data[key] : undefined;
        const next = await fn(current);
        if (next !== undefined) {
          Object.defineProperty(data, key, {
            value: next,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          await writeFileAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`, this.#mode);
          this.#cache = undefined;
          return next;
        }
        return current;
      },
      signal,
    );
  }

  async set(key: string, value: T, signal?: AbortSignal): Promise<void> {
    await this.modify(key, () => value, signal);
  }

  async delete(key: string, signal?: AbortSignal): Promise<boolean> {
    return withFileLock(
      this.filePath,
      async () => {
        this.#cache = undefined;
        const data = await this.readAll();
        if (!Object.hasOwn(data, key)) return false;
        delete data[key];
        await writeFileAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`, this.#mode);
        this.#cache = undefined;
        return true;
      },
      signal,
    );
  }
}
