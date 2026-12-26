import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { errorMessage } from "../../shared/guards.ts";
import { alignUtf8End } from "../../shared/truncate.ts";
import type { BackgroundShellInput, ShellResult } from "./docs.ts";
import type { TaskLogStatus } from "./output.ts";
import { notifyTaskOutput } from "./stream.ts";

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
  #lines = 0;
  #received = 0;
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

  get opened(): boolean {
    return this.#opening !== undefined;
  }

  write(text: string, retain: { maxBytes: number; maxLines: number }): void {
    if (text.length === 0) return;
    const bytes = Buffer.from(text, "utf8");
    if (!this.opened) {
      this.#lines += text.split("\n").length - 1;
      this.#received += bytes.length;
      if (this.#received >= retain.maxBytes || this.#lines >= retain.maxLines) {
        void this.open();
      }
    }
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
        const flushed = stream.write(chunk, (error) => {
          if (!error) notifyTaskOutput(this.path);
        });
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

export async function runShell(
  env: ExecutionEnv,
  input: BackgroundShellInput,
  programs: readonly string[] | undefined,
  onOutput: (text: string) => void,
  context: Context,
): Promise<ShellResult> {
  const powershell = input.shell === "powershell";
  const commands = powershell ? buildPowerShellCommands(input.command, programs) : [input.command];
  let result: Awaited<ReturnType<ExecutionEnv["exec"]>> | undefined;
  for (const command of commands) {
    if (context.abortSignal?.aborted) return { status: "cancelled", cancelReason: "abort" };
    result = await env.exec(
      command,
      {
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        env: { ...(powershell ? { POWERSHELL_TELEMETRY_OPTOUT: "1" } : {}), ...input.env },
        inheritEnv: input.inheritEnv ?? true,
        ...(input.timeout === undefined ? {} : { timeout: input.timeout }),
        onOutput,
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
