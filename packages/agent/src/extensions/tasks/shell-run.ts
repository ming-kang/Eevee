import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { type Context, withAbortSignal, withoutAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { errorMessage } from "../../shared/guards.ts";
import { alignUtf8End } from "../../shared/truncate.ts";
import type { BackgroundShellInput, ShellResult } from "./docs.ts";
import type { TaskLogStatus } from "./output.ts";

export const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;

const POWERSHELL_UTF8 = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}";
const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
] as const;

export class TaskLogWriter {
  readonly path: string;
  readonly maxBytes: number;
  #opening: Promise<void> | undefined;
  #stream: WriteStream | undefined;
  #queue: Buffer[] = [];
  #pumping = false;
  #closing = false;
  #truncated = false;
  #error: string | undefined;
  #written = 0;
  #dropped = 0;
  #waiters: Array<() => void> = [];

  constructor(path: string, maxBytes: number) {
    this.path = path;
    this.maxBytes = maxBytes;
  }

  open(): Promise<void> {
    this.#opening ??= this.#open();
    return this.#opening;
  }

  async #open(): Promise<void> {
    try {
      await mkdir(dirname(this.path), { recursive: true });
      const stream = createWriteStream(this.path, { flags: "w", highWaterMark: 256 * 1024 });
      stream.on("error", (error) => {
        this.#error ??= errorMessage(error);
      });
      this.#stream = stream;
      this.#pump();
      await new Promise<void>((resolve) => {
        stream.once("open", () => resolve());
        stream.once("error", () => resolve());
      });
    } catch (error) {
      this.#error ??= errorMessage(error);
      this.#queue = [];
    }
  }

  write(text: string): void {
    if (text.length === 0) return;
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length === 0) return;
    if (this.#written + bytes.length <= this.maxBytes) {
      this.#written += bytes.length;
      this.#enqueue(bytes);
      return;
    }
    const remaining = Math.max(0, this.maxBytes - this.#written);
    if (remaining > 0) {
      const end = alignUtf8End(bytes, remaining);
      if (end > 0) {
        const prefix = bytes.subarray(0, end);
        this.#written += prefix.length;
        this.#enqueue(prefix);
      }
    }
    this.#truncated = true;
    this.#dropped += bytes.length;
  }

  #enqueue(chunk: Buffer): void {
    if (this.#closing || this.#error !== undefined) return;
    this.#queue.push(chunk);
    if (this.#stream !== undefined) this.#pump();
  }

  #pump(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    void (async () => {
      while (this.#queue.length > 0) {
        const chunk = this.#queue.shift();
        if (chunk === undefined) break;
        const stream = this.#stream;
        if (stream === undefined || stream.destroyed) {
          this.#queue = [];
          break;
        }
        const flushed = stream.write(chunk);
        if (!flushed) {
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              stream.off("drain", finish);
              stream.off("error", finish);
              stream.off("close", finish);
              resolve();
            };
            stream.on("drain", finish);
            stream.on("error", finish);
            stream.on("close", finish);
          });
        }
      }
      this.#pumping = false;
      if (this.#queue.length > 0) {
        this.#pump();
        return;
      }
      for (const waiter of this.#waiters.splice(0)) waiter();
    })();
  }

  #drained(): Promise<void> {
    if (!this.#pumping && this.#queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#waiters.push(resolve);
    });
  }

  status(): TaskLogStatus {
    return {
      logTruncated: this.#truncated,
      ...(this.#error === undefined ? {} : { logError: this.#error }),
      ...(this.#dropped > 0 ? { droppedBytes: this.#dropped } : {}),
    };
  }

  async close(): Promise<TaskLogStatus> {
    this.#closing = true;
    if (this.#opening === undefined) this.#queue = [];
    await this.#opening;
    await this.#drained();
    const stream = this.#stream;
    this.#stream = undefined;
    if (stream !== undefined && !stream.destroyed) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          stream.off("finish", done);
          stream.off("error", onError);
          resolve();
        };
        const onError = (error: unknown) => {
          this.#error ??= errorMessage(error);
          done();
        };
        const timer = setTimeout(() => {
          stream.destroy();
          done();
        }, 500);
        timer.unref?.();
        stream.once("finish", done);
        stream.once("error", onError);
        stream.end();
      });
    }
    return this.status();
  }
}

function buildPowerShellCommands(
  script: string,
  programs: readonly string[] = ["pwsh", "powershell"],
): readonly (readonly string[])[] {
  const fullScript = `${POWERSHELL_UTF8}\n${script}`;
  return programs.map((program) => [program, ...POWERSHELL_ARGS, fullScript]);
}

export type ShellRunOptions = {
  readonly env: ExecutionEnv;
  readonly input: Pick<
    BackgroundShellInput,
    "command" | "shell" | "cwd" | "timeout" | "env" | "inheritEnv"
  >;
  readonly programs?: readonly string[];
  readonly log?: TaskLogWriter;
  readonly keepInMemory?: { readonly maxBytes: number; readonly maxLines: number };
  readonly onOutput?: (text: string) => void;
};

export class ShellRun {
  readonly done: Promise<ShellResult>;
  readonly claimed: Promise<void>;
  readonly #options: ShellRunOptions;
  readonly #controller = new AbortController();
  #onOutput: ((text: string) => void) | undefined;
  #claim!: () => void;
  #settled = false;
  #logOpened = false;
  #bytes = 0;
  #lines = 0;
  #lastOutputAt: number | undefined;

  constructor(options: ShellRunOptions, context: Context) {
    this.#options = options;
    this.#onOutput = options.onOutput;
    this.claimed = new Promise((resolve) => {
      this.#claim = resolve;
    });
    if (options.keepInMemory === undefined) void this.openLog();
    this.done = this.#run(withAbortSignal(this.#controller.signal, withoutAbortSignal(context)));
  }

  get settled(): boolean {
    return this.#settled;
  }

  abort(): void {
    this.#controller.abort();
  }

  follow(signal: AbortSignal | undefined): () => void {
    if (signal === undefined) return () => {};
    const abort = () => this.abort();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    return () => signal.removeEventListener("abort", abort);
  }

  claim(onOutput: (text: string) => void): void {
    this.#onOutput = onOutput;
    this.#claim();
  }

  async openLog(): Promise<void> {
    if (this.#options.log === undefined) return;
    this.#logOpened = true;
    await this.#options.log.open();
  }

  #receive(text: string): void {
    if (text.length === 0) return;
    this.#lastOutputAt = Date.now();
    this.#options.log?.write(text);
    const limits = this.#options.keepInMemory;
    if (limits !== undefined && !this.#logOpened) {
      this.#bytes += Buffer.byteLength(text);
      this.#lines += text.split("\n").length - 1;
      if (this.#bytes >= limits.maxBytes || this.#lines >= limits.maxLines) void this.openLog();
    }
    this.#onOutput?.(text);
  }

  async #run(context: Context): Promise<ShellResult> {
    const outcome = await this.#execute(context).catch(
      (error: unknown): ShellResult => ({ status: "failed", error: errorMessage(error) }),
    );
    const { log } = this.#options;
    const status = await log?.close();
    this.#settled = true;
    return {
      ...outcome,
      ...(log === undefined || !this.#logOpened ? {} : { logPath: log.path }),
      ...(status?.logTruncated ? { logTruncated: true } : {}),
      ...(status?.logError === undefined ? {} : { logError: status.logError }),
      ...(status?.droppedBytes === undefined ? {} : { droppedBytes: status.droppedBytes }),
      ...(this.#lastOutputAt === undefined ? {} : { lastOutputAt: this.#lastOutputAt }),
    };
  }

  async #execute(context: Context): Promise<ShellResult> {
    const { env, input, programs } = this.#options;
    const powershell = input.shell === "powershell";
    const commands = powershell
      ? buildPowerShellCommands(input.command, programs)
      : [input.command];
    let result: Awaited<ReturnType<ExecutionEnv["exec"]>> | undefined;
    for (const command of commands) {
      result = await env.exec(
        command,
        {
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          env: { ...(powershell ? { POWERSHELL_TELEMETRY_OPTOUT: "1" } : {}), ...input.env },
          inheritEnv: input.inheritEnv ?? true,
          ...(input.timeout === undefined ? {} : { timeout: input.timeout }),
          onOutput: (text) => this.#receive(text),
        },
        context,
      );
      if (result.ok || result.error.code !== "spawn_error") break;
    }
    if (result === undefined) return { status: "failed", error: "No command to run" };
    if (result.ok) {
      const { exitCode } = result.value;
      return { status: exitCode === 0 ? "completed" : "failed", exitCode };
    }
    const { code, message } = result.error;
    if (code === "timeout") return { status: "timed_out", error: `timeout:${input.timeout}` };
    if (code === "aborted") return { status: "cancelled", cancelReason: "abort", error: message };
    return { status: "failed", error: message };
  }
}
