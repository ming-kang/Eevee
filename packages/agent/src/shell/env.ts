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
import { normalizePosixBashCommand } from "./normalize.ts";
import { withWindowsJob } from "./windows-job.ts";

type ManagedExecutionEnvOptions = {
  readonly cwd: string;
  readonly shellPath?: string;
  readonly shellEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly watch?: NodeWatchOptions;
  readonly execEnv?: ExecutionEnv;
  readonly readMounts?: () => Promise<readonly Mount[]>;
};

export class ManagedExecutionEnv extends NodeExecutionEnv {
  readonly platform: NodeJS.Platform;
  readonly #options: ManagedExecutionEnvOptions;
  readonly #loadMounts: () => Promise<readonly Mount[]>;
  #shell: Promise<string | undefined> | undefined;
  #bash: Promise<NodeExecutionEnv> | undefined;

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

  #bashFor(shellPath: string): Promise<NodeExecutionEnv> {
    this.#bash ??= Promise.resolve(
      new NodeExecutionEnv({
        cwd: this.cwd,
        shellPath,
        ...(this.#options.shellEnv === undefined ? {} : { shellEnv: this.#options.shellEnv }),
        ...(this.#options.watch === undefined ? {} : { watch: this.#options.watch }),
      }),
    );
    return this.#bash;
  }

  override async absolutePath(path: string, context: Context): Promise<Result<string, FileError>> {
    const posixStyle = this.platform === "win32" && path.startsWith("/") && !path.startsWith("//");
    return super.absolutePath(
      posixStyle ? rewriteMsysPath(path, await this.#loadMounts()) : path,
      context,
    );
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    const target =
      typeof command === "string"
        ? normalizePosixBashCommand(command, this.platform).command
        : command;
    const { execEnv } = this.#options;
    if (execEnv !== undefined) return execEnv.exec(target, options, context);
    if (this.platform !== "win32" || process.platform !== "win32") {
      return super.exec(target, options, context);
    }
    if (typeof target !== "string") {
      const program = target[0];
      if (program === undefined) return super.exec(target, options, context);
      return withWindowsJob(program, context.abortSignal, () =>
        super.exec(target, options, context),
      );
    }
    const program = this.#options.shellPath ?? (await this.#resolveShell());
    if (program === undefined) return super.exec(target, options, context);
    if (this.#options.shellPath !== undefined) {
      return withWindowsJob(program, context.abortSignal, () =>
        super.exec(target, options, context),
      );
    }
    const bash = await this.#bashFor(program);
    bash.cwd = this.cwd;
    return withWindowsJob(program, context.abortSignal, () => bash.exec(target, options, context));
  }

  override async cleanup(context: Context): Promise<void> {
    await super.cleanup(context);
    if (this.#bash !== undefined) {
      const bash = await this.#bash.catch(() => undefined);
      await bash?.cleanup(context);
    }
    await this.#options.execEnv?.cleanup(context);
  }
}

export function createManagedExecutionEnv(
  options: ManagedExecutionEnvOptions,
): ManagedExecutionEnv {
  return new ManagedExecutionEnv(options);
}
