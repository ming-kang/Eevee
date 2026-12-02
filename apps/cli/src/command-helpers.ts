import { isAbsolute, parse, relative, resolve, sep } from "node:path";
import { connectLocalEngine, type LocalEngineConnection } from "@eevee/engine";
import { type ApiError, ProjectIdSchema, parseWithSchema } from "@eevee/protocol";
import { EeveeApiError, type EeveeClient } from "@eevee/protocol/client";
import { installSignalAbort } from "./args.ts";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_CANCELLED = 2;
export const EXIT_SIGINT = 130;

export class CliExitError extends Error {
  readonly exitCode: number;
  readonly printed: boolean;

  constructor(exitCode: number, message = "", options?: { readonly printed?: boolean }) {
    super(message);
    this.name = "CliExitError";
    this.exitCode = exitCode;
    this.printed = options?.printed ?? false;
  }
}

export function formatApiError(error: ApiError): string {
  const detail = error.detail?.trim();
  return detail
    ? `[${error.code}] ${error.message} (${detail})`
    : `[${error.code}] ${error.message}`;
}

export function formatCliError(error: unknown, json = false): string {
  if (error instanceof EeveeApiError) {
    return json ? JSON.stringify({ error: error.error }, null, 2) : formatApiError(error.error);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (json) {
    return JSON.stringify({ error: { code: "cli_error", message } }, null, 2);
  }
  return message;
}

export function writeCliError(
  error: unknown,
  json = false,
  stderr: NodeJS.WritableStream = process.stderr,
): void {
  stderr.write(`${formatCliError(error, json)}\n`);
}

function normalizePathForMatch(inputPath: string): string {
  const resolved = resolve(inputPath);
  const { root } = parse(resolved);
  const normalized = resolved === root ? resolved : resolved.replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function matchWorkspaceDepth(workspacePath: string, currentDir: string): number | undefined {
  const ws = normalizePathForMatch(workspacePath);
  const cur = normalizePathForMatch(currentDir);
  if (ws === cur) return ws.length + 1;
  const rel = relative(ws, cur);
  if (rel.length === 0) return ws.length + 1;
  if (
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  ) {
    return undefined;
  }
  return ws.length;
}

export async function resolveProjectId(
  client: EeveeClient,
  explicitProjectId: string | undefined,
  cwd: string = process.cwd(),
): Promise<string> {
  if (explicitProjectId !== undefined) {
    return parseWithSchema(ProjectIdSchema, explicitProjectId, "--project");
  }

  const { projects } = await client.listProjects();
  if (projects.length === 0) {
    throw new Error('No projects found. Create one with "ev project create" or run "ev setup".');
  }

  let bestScore = -1;
  const bestMatches: string[] = [];

  for (const project of projects) {
    let projectBest = -1;
    for (const workspace of project.workspaces) {
      const score = matchWorkspaceDepth(workspace, cwd);
      if (score !== undefined && score > projectBest) {
        projectBest = score;
      }
    }
    if (projectBest < 0) continue;
    if (projectBest > bestScore) {
      bestScore = projectBest;
      bestMatches.length = 0;
      bestMatches.push(project.id);
    } else if (projectBest === bestScore) {
      bestMatches.push(project.id);
    }
  }

  if (bestMatches.length === 1 && bestMatches[0] !== undefined) {
    return bestMatches[0];
  }
  if (bestMatches.length > 1) {
    throw new Error(
      `Multiple projects match ${resolve(cwd)} (${bestMatches.join(", ")}). Pass -p <project>.`,
    );
  }
  if (projects.length === 1 && projects[0] !== undefined) {
    return projects[0].id;
  }
  const available = projects.map((project) => project.id).join(", ");
  throw new Error(
    `Multiple projects exist (${available}) and none matches ${resolve(cwd)}. Pass -p <project>.`,
  );
}

export type JsonOptions = {
  readonly json?: boolean;
};

export function printResult<T>(
  result: T,
  options: JsonOptions,
  format: (result: T) => string | undefined,
): void {
  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const formatted = format(result);
  if (formatted !== undefined) {
    console.log(formatted);
  }
}

export async function runEngineCommand<T>(
  env: NodeJS.ProcessEnv,
  options: JsonOptions,
  run: (client: EeveeClient, connection: LocalEngineConnection) => Promise<T>,
  format: (result: T) => string | undefined,
): Promise<void> {
  const connection = await connectLocalEngine(env);
  const result = await run(connection.client, connection);
  printResult(result, options, format);
}

export async function runAbortableEngineCommand<T>(
  env: NodeJS.ProcessEnv,
  options: JsonOptions,
  run: (
    client: EeveeClient,
    signal: AbortSignal,
    connection: LocalEngineConnection,
  ) => Promise<T | undefined>,
  format: (result: T) => string | undefined,
  onAbort?: () => void,
): Promise<void> {
  const connection = await connectLocalEngine(env);
  const result = await withSignalAbort(
    (signal) => run(connection.client, signal, connection),
    onAbort,
  );
  if (result !== undefined) {
    printResult(result, options, format);
  }
}

export async function runStreamCommand<E extends { readonly type: string }>(
  env: NodeJS.ProcessEnv,
  options: JsonOptions,
  openStream: (
    client: EeveeClient,
    signal: AbortSignal,
  ) => AsyncIterable<E> | Promise<AsyncIterable<E>>,
  onEvent: (event: E) => void,
  formatJson: (event: E) => unknown = (event) => event,
): Promise<void> {
  const connection = await connectLocalEngine(env);
  await withSignalAbort(async (signal) => {
    const stream = await openStream(connection.client, signal);
    for await (const event of stream) {
      if (options.json) {
        const payload = formatJson(event);
        if (payload !== undefined) {
          process.stdout.write(`${JSON.stringify(payload)}\n`);
        }
      } else {
        onEvent(event);
      }
      if (event.type === "end" || event.type === "removed") break;
    }
  });
}

export async function runProjectStreamCommand<E extends { readonly type: string }>(
  env: NodeJS.ProcessEnv,
  options: JsonOptions,
  explicitProject: string | undefined,
  openStream: (
    client: EeveeClient,
    projectId: string,
    signal: AbortSignal,
  ) => AsyncIterable<E> | Promise<AsyncIterable<E>>,
  onEvent: (event: E, projectId: string) => void,
  formatJson?: (event: E, projectId: string) => unknown,
): Promise<void> {
  let resolvedProjectId = "";
  await runStreamCommand(
    env,
    options,
    async (client, signal) => {
      resolvedProjectId = await resolveProjectId(client, explicitProject);
      return openStream(client, resolvedProjectId, signal);
    },
    (event) => onEvent(event, resolvedProjectId),
    formatJson === undefined ? (event) => event : (event) => formatJson(event, resolvedProjectId),
  );
}

export async function withSignalAbort<T>(
  run: (signal: AbortSignal, controller: AbortController) => Promise<T>,
  onAbort?: () => void,
): Promise<T | undefined> {
  const controller = new AbortController();
  const cleanup = installSignalAbort(controller);
  const handleAbort = () => onAbort?.();
  if (onAbort !== undefined) {
    controller.signal.addEventListener("abort", handleAbort, { once: true });
  }
  try {
    return await run(controller.signal, controller);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    return undefined;
  } finally {
    if (onAbort !== undefined) {
      controller.signal.removeEventListener("abort", handleAbort);
    }
    cleanup();
  }
}
