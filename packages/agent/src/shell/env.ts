import type { Context } from "@earendil-works/chord/context";
import type {
  ExecutionEnv,
  ExecutionError,
  FileError,
  Result,
  ShellExecOptions,
  ShellExecResult,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv, type NodeWatchOptions } from "@earendil-works/pi-durable/env/node";
import { resolveWindowsBash } from "./discovery.ts";
import { createMountLoader, type Mount, rewriteMsysPath } from "./mounts.ts";
import { type NormalizeCommandResult, normalizePosixBashCommand } from "./normalize.ts";
import { withWindowsJob } from "./windows-job.ts";

export type ManagedExecutionEnvOptions = {
  readonly cwd: string;
  readonly shellPath?: string;
  readonly shellEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly watch?: NodeWatchOptions;
  readonly execEnv?: ExecutionEnv;
  readonly readMounts?: () => Promise<readonly Mount[]>;
};

function isPlatformEnv(
  env: ExecutionEnv,
): env is ExecutionEnv & { readonly platform: NodeJS.Platform } {
  return "platform" in env && typeof env.platform === "string";
}

export function normalizeCommandForEnv(
  env: ExecutionEnv,
  command: string,
  platform?: NodeJS.Platform,
): NormalizeCommandResult {
  const effectivePlatform = platform ?? (isPlatformEnv(env) ? env.platform : process.platform);
  return normalizePosixBashCommand(command, effectivePlatform);
}

export class ManagedExecutionEnv extends NodeExecutionEnv {
  readonly platform: NodeJS.Platform;
  readonly #options: ManagedExecutionEnvOptions;
  readonly #loadMounts: () => Promise<readonly Mount[]>;
  #shell: Promise<string | undefined> | undefined;
  #bash: NodeExecutionEnv | undefined;

  constructor(options: ManagedExecutionEnvOptions) {
    super({
      cwd: options.cwd,
      ...(options.shellPath === undefined ? {} : { shellPath: options.shellPath }),
      ...(options.shellEnv === undefined ? {} : { shellEnv: options.shellEnv }),
      ...(options.watch === undefined ? {} : { watch: options.watch }),
    });
    this.platform = options.platform ?? process.platform;
    this.#options = options;
    this.#loadMounts = createMountLoader({
      resolveShell: () => this.#resolveShell(),
      ...(options.shellEnv === undefined ? {} : { env: options.shellEnv }),
      ...(options.readMounts === undefined ? {} : { readMounts: options.readMounts }),
    });
  }

  #resolveShell(): Promise<string | undefined> {
    this.#shell ??= resolveWindowsBash({
      ...(this.#options.shellPath === undefined ? {} : { shellPath: this.#options.shellPath }),
      ...(this.#options.shellEnv === undefined ? {} : { env: this.#options.shellEnv }),
    });
    return this.#shell;
  }

  override async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    const posixStyle = this.platform === "win32" && path.startsWith("/") && !path.startsWith("//");
    return super.absolutePath(
      posixStyle ? rewriteMsysPath(path, await this.#loadMounts()) : path,
      context,
    );
  }

  override exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    return this.execPrepared(
      typeof command === "string"
        ? normalizePosixBashCommand(command, this.platform).command
        : command,
      options,
      context,
    );
  }

  async execPrepared(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const { execEnv, shellPath, shellEnv, watch } = this.#options;
    if (execEnv !== undefined) return execEnv.exec(command, options, context);
    const execute = () => super.exec(command, options, context);
    if (this.platform !== "win32" || process.platform !== "win32") return execute();
    const program =
      typeof command === "string" ? (shellPath ?? (await this.#resolveShell())) : command[0];
    if (!program) return execute();
    if (typeof command !== "string" || shellPath !== undefined) {
      return withWindowsJob(program, context.abortSignal, execute);
    }
    this.#bash ??= new NodeExecutionEnv({
      cwd: this.cwd,
      shellPath: program,
      ...(shellEnv === undefined ? {} : { shellEnv }),
      ...(watch === undefined ? {} : { watch }),
    });
    const bash = this.#bash;
    bash.cwd = this.cwd;
    return withWindowsJob(program, context.abortSignal, () => bash.exec(command, options, context));
  }

  override async cleanup(context: Context): Promise<void> {
    await super.cleanup(context);
    await this.#bash?.cleanup(context);
    await this.#options.execEnv?.cleanup(context);
  }
}

export function createManagedExecutionEnv(
  options: ManagedExecutionEnvOptions,
): ManagedExecutionEnv {
  return new ManagedExecutionEnv(options);
}
