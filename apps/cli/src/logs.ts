import { watch } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { dataDirLayout, resolveDataDir } from "@eevee/engine/runtime";

export function parseLineCount(value: string): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error("Lines must be a non-negative integer");
  }
  return parsed;
}

export function tailLines(content: string, count: number): string {
  if (count <= 0 || content.length === 0) return "";
  const normalized = content.replace(/\r\n/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (trimmed.length === 0) return "\n";
  const lines = trimmed.split("\n");
  return `${lines.slice(-count).join("\n")}\n`;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

async function readChunkFromOffset(
  filePath: string,
  offset: number,
): Promise<{ readonly text: string; readonly nextOffset: number }> {
  try {
    const handle = await open(filePath, "r");
    try {
      const { size } = await handle.stat();
      const start = size < offset ? 0 : offset;
      const length = size - start;
      if (length <= 0) return { text: "", nextOffset: start };
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      return {
        text: buffer.subarray(0, bytesRead).toString("utf8"),
        nextOffset: start + bytesRead,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (isEnoent(error)) return { text: "", nextOffset: 0 };
    throw error;
  }
}

export type LogsOptions = {
  readonly lines?: number;
  readonly follow?: boolean;
  readonly write?: (chunk: string) => void;
  readonly signal?: AbortSignal;
};

export async function showLogs(env: NodeJS.ProcessEnv, options: LogsOptions = {}): Promise<void> {
  const lines = options.lines ?? 50;
  const follow = options.follow === true;
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const { daemonLogFile } = dataDirLayout(resolveDataDir(env));

  let offset = 0;
  let exists = true;
  try {
    const info = await stat(daemonLogFile);
    offset = info.size;
    const content = await readFile(daemonLogFile, "utf8");
    const output = tailLines(content, lines);
    if (output.length > 0) write(output);
  } catch (error) {
    if (!isEnoent(error)) throw error;
    exists = false;
    if (!follow) {
      write(`No daemon log found at ${daemonLogFile}\n`);
      return;
    }
    write(`Waiting for daemon log at ${daemonLogFile}...\n`);
  }

  if (!follow) return;

  const done = Promise.withResolvers<void>();
  let reading = false;
  let queued = false;
  let watcher: ReturnType<typeof watch> | undefined;

  const pump = async (): Promise<void> => {
    if (reading) {
      queued = true;
      return;
    }
    reading = true;
    try {
      do {
        queued = false;
        const { text, nextOffset } = await readChunkFromOffset(daemonLogFile, offset);
        offset = nextOffset;
        if (text.length > 0) write(text);
        if (!exists && nextOffset > 0) {
          exists = true;
          attachWatcher();
        }
      } while (queued);
    } catch {
      // Ignore transient file read errors while following
    } finally {
      reading = false;
    }
  };

  const attachWatcher = (): void => {
    if (watcher) return;
    try {
      watcher = watch(daemonLogFile, () => {
        void pump();
      });
      watcher.on("error", () => {
        watcher?.close();
        watcher = undefined;
      });
    } catch {
      watcher = undefined;
    }
  };

  if (exists) attachWatcher();

  const stop = (): void => done.resolve();
  const interval = setInterval(() => {
    void pump();
  }, 250);
  interval.unref();

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  options.signal?.addEventListener("abort", stop, { once: true });

  try {
    if (options.signal?.aborted) return;
    await done.promise;
  } finally {
    clearInterval(interval);
    watcher?.close();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    options.signal?.removeEventListener("abort", stop);
  }
}
