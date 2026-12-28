import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { errorMessage } from "../../shared/guards.ts";
import { alignUtf8End } from "../../shared/truncate.ts";
import type { BackgroundShellInput, ShellEnvironment, ShellResult } from "./docs.ts";
import type { TaskLogStatus } from "./output.ts";
import { notifyTaskOutput } from "./stream.ts";

export const DEFAULT_MAX_LOG_BYTES = 20 * 1024 * 1024;
const LOG_IO_TIMEOUT_MS = 500;

export type CreateLogStream = (
  path: string,
  options: { flags: string; highWaterMark: number },
) => WriteStream;

const POWERSHELL_UTF8 = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}";
const POWERSHELL_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-Command",
] as const;

function streamEvent(stream: WriteStream, event: "open" | "drain" | "finish"): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      stream.off("error", fail);
      resolve();
    };
    const fail = (error: Error) => {
      stream.off(event, done);
      reject(error);
    };
    stream.once(event, done);
    stream.once("error", fail);
  });
}

export class TaskLogWriter {
  readonly path: string;
  readonly maxBytes: number;
  #opening: Promise<void> | undefined;
  #stream: WriteStream | undefined;
  #tail: Promise<void> = Promise.resolve();
  #closing = false;
  #prefix: Buffer[] = [];
  #fileReady = false;
  #error: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #received = 0;
  #lines = 0;
  #truncated = false;
  readonly #createStream: CreateLogStream;

  constructor(
    path: string,
    maxBytes: number,
    createStream: CreateLogStream = (file, opts) => createWriteStream(file, opts),
  ) {
    this.path = path;
    this.maxBytes = maxBytes;
    this.#createStream = createStream;
  }

  async #bounded(operation: Promise<void>, stage: string): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Log ${stage} timed out`)), LOG_IO_TIMEOUT_MS);
          timer.unref?.();
          this.#timer = timer;
        }),
      ]);
    } catch (error) {
      this.#error ??= errorMessage(error);
      this.#stream?.destroy();
    } finally {
      clearTimeout(timer);
      if (this.#timer === timer) this.#timer = undefined;
    }
  }

  open(): Promise<void> {
    if (!this.#opening && !this.#closing) {
      this.#opening = this.#bounded(this.#openStream(), "open");
      this.#tail = this.#opening;
      for (const chunk of this.#prefix) this.#enqueue(chunk);
      this.#prefix = [];
    }
    return this.#opening ?? Promise.resolve();
  }

  async #openStream(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    if (this.#error) return;
    const stream = this.#createStream(this.path, { flags: "w", highWaterMark: 256 * 1024 });
    this.#stream = stream;
    stream.on("error", (error) => {
      this.#error ??= errorMessage(error);
    });
    await streamEvent(stream, "open");
    if (!this.#error) this.#fileReady = true;
  }

  get ready(): boolean {
    return this.#fileReady;
  }

  write(text: string, retain: { maxBytes: number; maxLines: number }): void {
    if (!text || this.#closing || this.#error) return;
    const bytes = Buffer.from(text, "utf8");
    const end = this.#truncated ? 0 : alignUtf8End(bytes, this.maxBytes - this.#received);
    this.#received += bytes.length;
    if (end < bytes.length) this.#truncated = true;
    if (end) {
      const chunk = bytes.subarray(0, end);
      if (this.#opening) this.#enqueue(chunk);
      else this.#prefix.push(chunk);
    }
    if (!this.#opening) {
      this.#lines += text.split("\n").length - 1;
      if (this.#received >= retain.maxBytes || this.#lines >= retain.maxLines) {
        void this.open();
      }
    }
  }

  #enqueue(bytes: Buffer): void {
    this.#tail = this.#tail
      .then(async () => {
        const stream = this.#stream;
        if (!stream || stream.destroyed || this.#error) return;
        const flowing = stream.write(bytes, (error) => {
          if (error) this.#error ??= errorMessage(error);
          else {
            this.#timer?.refresh();
            notifyTaskOutput(this.path);
          }
        });
        if (!flowing) await streamEvent(stream, "drain");
      })
      .catch((error: unknown) => {
        this.#error ??= errorMessage(error);
      });
  }

  status(): TaskLogStatus {
    return {
      logTruncated: this.#truncated,
      ...(this.#error === undefined ? {} : { logError: this.#error }),
    };
  }

  async close(): Promise<TaskLogStatus> {
    this.#closing = true;
    this.#prefix = [];
    if (this.#opening) await this.#bounded(this.#finish(), "write");
    return this.status();
  }

  async #finish(): Promise<void> {
    await this.#tail;
    const stream = this.#stream;
    if (!stream || stream.destroyed) return;
    const finished = streamEvent(stream, "finish");
    stream.end();
    await finished;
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
  shellEnvironment: ShellEnvironment | undefined,
  programs: readonly string[] | undefined,
  onOutput: (text: string) => void,
  context: Context,
): Promise<ShellResult> {
  const powershell = input.shell === "powershell";
  const commands = powershell ? buildPowerShellCommands(input.command, programs) : [input.command];
  let result: Awaited<ReturnType<ExecutionEnv["exec"]>> | undefined;
  for (const command of commands) {
    if (context.abortSignal?.aborted) return { status: "cancelled", cancelReason: "abort" };
    const project = shellEnvironment?.();
    if (project?.revision !== input.envRevision) {
      return {
        status: "failed",
        error: "Project environment changed before launch. Resubmit the command.",
      };
    }
    if (project && Object.values(project.values).some((value) => value.includes("\0"))) {
      return { status: "failed", error: "Project environment contains a null byte." };
    }
    result = await env.exec(
      command,
      {
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        env: { ...(powershell ? { POWERSHELL_TELEMETRY_OPTOUT: "1" } : {}), ...project?.values },
        inheritEnv: true,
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
