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
import { type ResolvedPowerShell, resolvePowerShell } from "../../shell/discovery.ts";
import { normalizeCommandForEnv } from "../../shell/env.ts";

const EMPTY_BUFFER = Buffer.alloc(0);

export const RETAINED_OUTPUT_BYTES = 2 * 1024 * 1024;

const powerShellCache = new Map<string, Promise<ResolvedPowerShell | undefined>>();

function resolvePowerShellCached(
  platform: NodeJS.Platform | undefined,
  envOverride: Record<string, string> | undefined,
): Promise<ResolvedPowerShell | undefined> {
  const effectivePlatform = platform ?? process.platform;
  const effectivePath =
    envOverride === undefined
      ? (process.env.PATH ?? process.env.Path ?? "")
      : (envOverride.PATH ?? envOverride.Path ?? process.env.PATH ?? process.env.Path ?? "");
  const key = `${effectivePlatform}\0${effectivePath}`;
  let pending = powerShellCache.get(key);
  if (pending === undefined) {
    pending = resolvePowerShell({
      ...(platform === undefined ? {} : { platform }),
      ...(envOverride === undefined ? {} : { env: { ...process.env, ...envOverride } }),
    }).then(
      (result) => {
        if (result === undefined) powerShellCache.delete(key);
        return result;
      },
      (error) => {
        powerShellCache.delete(key);
        throw error;
      },
    );
    powerShellCache.set(key, pending);
  }
  return pending;
}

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
  let head = 0;
  let headOffset = 0;
  let retainedBytes = 0;
  let totalBytes = 0;
  const listeners = new Set<(chunk: string) => void>();

  const compactRetained = (): void => {
    if (retainedBytes <= RETAINED_OUTPUT_BYTES) return;
    let excess = retainedBytes - RETAINED_OUTPUT_BYTES;
    while (head < chunks.length) {
      const first = chunks[head] as Buffer;
      const available = first.length - headOffset;
      if (excess < available) break;
      excess -= available;
      retainedBytes -= available;
      head++;
      headOffset = 0;
    }
    if (head < chunks.length && excess > 0) {
      headOffset += excess;
      retainedBytes -= excess;
    }
    while (head < chunks.length) {
      const current = chunks[head] as Buffer;
      if (headOffset >= current.length) {
        head++;
        headOffset = 0;
        continue;
      }
      if (((current[headOffset] ?? 0) & 0xc0) === 0x80) {
        headOffset++;
        retainedBytes--;
        continue;
      }
      break;
    }
    if (head >= chunks.length) {
      chunks = [];
      head = 0;
      headOffset = 0;
      retainedBytes = 0;
    } else if (head > 64 && head * 2 >= chunks.length) {
      chunks = chunks.slice(head);
      head = 0;
    }
  };

  const materializeBytes = (): Buffer => {
    if (retainedBytes === 0) return EMPTY_BUFFER;
    const activeCount = chunks.length - head;
    if (activeCount === 1) {
      const only = chunks[head] as Buffer;
      const result = headOffset === 0 ? only : Buffer.from(only.subarray(headOffset));
      chunks = [result];
      head = 0;
      headOffset = 0;
      return result;
    }
    const parts = headOffset === 0 ? chunks.slice(head) : chunks.slice(head);
    if (headOffset > 0 && parts[0] !== undefined) {
      parts[0] = parts[0].subarray(headOffset);
    }
    const combined = Buffer.concat(parts, retainedBytes);
    chunks = [combined];
    head = 0;
    headOffset = 0;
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
      options.resolvePowerShell ?? (() => resolvePowerShellCached(options.platform, options.env));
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
