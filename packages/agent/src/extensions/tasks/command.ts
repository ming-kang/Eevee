import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type {
  ExecutionEnv,
  ExecutionError,
  Result,
  ShellExecOptions,
  ShellExecResult,
  ShellSpillOptions,
} from "@earendil-works/pi-durable/env";
import type { TaskCancelReason, TaskShell } from "@eevee/protocol";
import { errorMessage } from "../../shared/guards.ts";
import { alignUtf8Start } from "../../shared/truncate.ts";
import { type ResolvedPowerShell, resolvePowerShell } from "../../shell/discovery.ts";
import { normalizeCommandForEnv } from "../../shell/env.ts";

const EMPTY_BUFFER = Buffer.alloc(0);

export const RETAINED_OUTPUT_BYTES = 2 * 1024 * 1024;

export type { TaskShell };
export type TaskKillReason = TaskCancelReason;

export type CommandOutcome =
  | { readonly kind: "exit"; readonly exitCode: number; readonly spillPath?: string }
  | {
      readonly kind: "error";
      readonly code: string;
      readonly message: string;
      readonly spillPath?: string;
    };

export type CommandOutput = {
  readonly text: string;
  readonly totalBytes: number;
  readonly droppedBytes: number;
};

export type CommandOutputBytes = {
  readonly bytes: Buffer;
  readonly totalBytes: number;
  readonly droppedBytes: number;
};

export type StartCommandOptions = {
  readonly shell?: TaskShell;
  readonly command: string;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly inheritEnv?: boolean;
  readonly timeoutSeconds?: number;
  readonly spill?: ShellSpillOptions;
  readonly platform?: NodeJS.Platform;
  readonly powerShell?: ResolvedPowerShell;
  readonly resolvePowerShell?: () => Promise<ResolvedPowerShell | undefined>;
};

export type RunningCommand = {
  readonly shell: TaskShell;
  readonly command: string;
  readonly cwd?: string;
  readonly rewrittenNul: boolean;
  readonly settled: boolean;
  readonly ready: Promise<void>;
  /** Set only by an explicit kill request, never by a shutdown cancellation. */
  readonly killed: boolean;
  readonly killReason?: TaskKillReason;
  readonly lastOutputAt?: number;
  readonly done: Promise<CommandOutcome>;
  output(): CommandOutput;
  outputBytes(): CommandOutputBytes;
  /** Live chunks only; earlier output is not replayed. */
  onOutput(listener: (chunk: string) => void): () => void;
  kill(reason: TaskKillReason): void;
  detachCancel(): void;
};

export function startCommand(env: ExecutionEnv, options: StartCommandOptions): RunningCommand {
  // Detached from caller context so background commands survive tool calls and host turns until kill().
  const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
  const shell: TaskShell = options.shell ?? "bash";
  let killed = false;
  let killReason: TaskKillReason | undefined;
  let lastOutputAt: number | undefined;
  let settled = false;
  let chunks: Buffer[] = [];
  let retainedBytes = 0;
  let totalBytes = 0;
  const listeners = new Set<(chunk: string) => void>();

  const compactRetained = (): void => {
    if (retainedBytes <= RETAINED_OUTPUT_BYTES) return;
    const combined =
      chunks.length === 1 && chunks[0] !== undefined
        ? chunks[0]
        : Buffer.concat(chunks, retainedBytes);
    const start = alignUtf8Start(combined, combined.length - RETAINED_OUTPUT_BYTES);
    const trimmed = Buffer.from(combined.subarray(start));
    chunks = trimmed.length > 0 ? [trimmed] : [];
    retainedBytes = trimmed.length;
  };

  const materializeBytes = (): Buffer => {
    if (retainedBytes === 0) return EMPTY_BUFFER;
    if (chunks.length === 1 && chunks[0] !== undefined) return chunks[0];
    const combined = Buffer.concat(chunks, retainedBytes);
    chunks = [combined];
    return combined;
  };

  const outputBytes = (): CommandOutputBytes => ({
    bytes: materializeBytes(),
    totalBytes,
    droppedBytes: totalBytes - retainedBytes,
  });

  const push = (chunk: string): void => {
    const bytes = Buffer.from(chunk, "utf8");
    totalBytes += bytes.length;
    retainedBytes += bytes.length;
    if (bytes.length > 0) {
      lastOutputAt = Date.now();
      chunks.push(bytes);
    }
    compactRetained();
    for (const listener of [...listeners]) {
      try {
        listener(chunk);
      } catch {}
    }
  };

  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  const normalized =
    shell === "bash"
      ? normalizeCommandForEnv(env, options.command, options.platform)
      : { command: options.command, rewrittenNul: false };

  const execOptions: ShellExecOptions = {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env: options.env ?? {},
    ...(options.inheritEnv === undefined ? {} : { inheritEnv: options.inheritEnv }),
    ...(options.timeoutSeconds === undefined ? {} : { timeout: options.timeoutSeconds }),
    ...(options.spill === undefined ? {} : { spill: options.spill }),
    onOutput: (text: string) => push(text),
  };

  const toOutcome = (
    result:
      | { readonly ok: true; readonly value: ShellExecResult }
      | {
          readonly ok: false;
          readonly error: { code: string; message: string; spillPath?: string };
        },
  ): CommandOutcome => {
    settled = true;
    if (result.ok) {
      return {
        kind: "exit",
        exitCode: result.value.exitCode,
        ...(result.value.spillPath === undefined ? {} : { spillPath: result.value.spillPath }),
      };
    }
    return {
      kind: "error",
      code: result.error.code,
      message: result.error.message,
      ...(result.error.spillPath === undefined ? {} : { spillPath: result.error.spillPath }),
    };
  };

  const runExec = (target: string | readonly string[]): Promise<CommandOutcome> => {
    let execPromise: Promise<Result<ShellExecResult, ExecutionError>>;
    try {
      execPromise = env.exec(target, execOptions, context);
    } catch (error) {
      settled = true;
      resolveReady();
      return Promise.resolve({
        kind: "error",
        code: "unknown",
        message: errorMessage(error),
      });
    }
    const outcomePromise = execPromise.then(
      (result) => {
        const outcome = toOutcome(result);
        resolveReady();
        return outcome;
      },
      (error) => {
        settled = true;
        resolveReady();
        return {
          kind: "error",
          code: "unknown",
          message: errorMessage(error),
        } satisfies CommandOutcome;
      },
    );
    void Promise.resolve().then(resolveReady);
    return outcomePromise;
  };

  const startExec = (): Promise<CommandOutcome> => {
    if (shell === "bash") {
      return runExec(normalized.command);
    }
    if (options.powerShell !== undefined) {
      return runExec([
        options.powerShell.executable,
        ...options.powerShell.buildArgs(options.command),
      ]);
    }
    const resolvePs =
      options.resolvePowerShell ??
      (() =>
        resolvePowerShell({
          ...(options.platform === undefined ? {} : { platform: options.platform }),
          ...(options.env === undefined ? {} : { env: { ...process.env, ...options.env } }),
        }));
    return resolvePs().then((ps) => {
      if (context.abortSignal?.aborted) {
        settled = true;
        resolveReady();
        return { kind: "error", code: "aborted", message: "aborted" } satisfies CommandOutcome;
      }
      if (ps === undefined) {
        settled = true;
        resolveReady();
        return {
          kind: "error",
          code: "shell_unavailable",
          message: "PowerShell executable (pwsh or powershell) is unavailable on this system.",
        } satisfies CommandOutcome;
      }
      return runExec([ps.executable, ...ps.buildArgs(options.command)]);
    });
  };

  const done = startExec().catch((error): CommandOutcome => {
    settled = true;
    resolveReady();
    return {
      kind: "error",
      code: "unknown",
      message: errorMessage(error),
    };
  });

  return {
    shell,
    command: options.command,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    rewrittenNul: normalized.rewrittenNul,
    get settled() {
      return settled;
    },
    ready,
    get killed() {
      return killed;
    },
    get killReason() {
      return killReason;
    },
    get lastOutputAt() {
      return lastOutputAt;
    },
    done,
    output: () => {
      const current = outputBytes();
      return {
        text: current.bytes.toString("utf8"),
        totalBytes: current.totalBytes,
        droppedBytes: current.droppedBytes,
      };
    },
    outputBytes,
    onOutput: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    kill: (reason: TaskKillReason) => {
      killed = true;
      killReason ??= reason;
      cancel();
    },
    detachCancel: () => {
      killReason ??= "abort";
      cancel();
    },
  };
}
