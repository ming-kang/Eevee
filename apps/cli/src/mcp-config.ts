import {
  type McpExposure,
  McpExposureInputSchema,
  type McpServerConfigPayload,
  McpServerConfigSchema,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  normalizeMcpExposure,
  type PatchMcpServerRequest,
  parseWithSchema,
} from "@eevee/protocol";
import { parseKeyValueFlags, parsePositiveIntFlag } from "./args.ts";

export type McpAddOptions = {
  project?: string;
  command?: string;
  args?: string[];
  url?: string;
  exposure?: string;
  description?: string;
  cwd?: string;
  env?: string[];
  header?: string[];
  timeout?: string;
  disabled?: boolean;
  router?: boolean;
  worker?: boolean;
  replace?: boolean;
  json?: boolean;
};

type ParsedMcpAddFields = {
  readonly isPartialOverride: boolean;
  readonly command?: string;
  readonly args?: string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly url?: string;
  readonly headers?: Record<string, string>;
  readonly description?: string;
  readonly exposure?: McpExposure;
  readonly timeout?: number;
  readonly enabled?: boolean;
  readonly roles?: { readonly router?: boolean; readonly worker?: boolean };
};

function parseMcpAddFields(
  options: McpAddOptions,
  projectId: string | undefined,
): ParsedMcpAddFields {
  if (options.command !== undefined && options.url !== undefined) {
    throw new Error(
      projectId === undefined
        ? "Specify exactly one of --command or --url"
        : "Cannot combine --command and --url",
    );
  }
  if (projectId === undefined && options.command === undefined && options.url === undefined) {
    throw new Error("Specify exactly one of --command or --url");
  }
  const isPartialOverride =
    projectId !== undefined && options.command === undefined && options.url === undefined;

  const env = parseKeyValueFlags(options.env, "--env");
  const headers = parseKeyValueFlags(options.header, "--header");
  const exposure =
    options.exposure === undefined
      ? undefined
      : normalizeMcpExposure(
          parseWithSchema(McpExposureInputSchema, options.exposure, "--exposure"),
        );
  const timeout =
    options.timeout === undefined ? undefined : parsePositiveIntFlag(options.timeout, "--timeout");
  const enabled = options.disabled === undefined ? undefined : !options.disabled;
  const roles =
    options.router !== undefined || options.worker !== undefined
      ? {
          ...(options.router === undefined ? {} : { router: options.router }),
          ...(options.worker === undefined ? {} : { worker: options.worker }),
        }
      : undefined;

  const hasAnyField =
    options.command !== undefined ||
    options.url !== undefined ||
    options.args !== undefined ||
    options.cwd !== undefined ||
    options.description !== undefined ||
    env !== undefined ||
    headers !== undefined ||
    exposure !== undefined ||
    timeout !== undefined ||
    enabled !== undefined ||
    roles !== undefined;

  if (isPartialOverride && !hasAnyField) {
    throw new Error(
      "Specify --command, --url, or at least one override flag (--exposure, --description, --timeout, --disabled, --router/--no-router, --worker/--no-worker)",
    );
  }

  return {
    isPartialOverride,
    ...(options.command === undefined ? {} : { command: options.command }),
    ...(options.args === undefined ? {} : { args: options.args }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(env === undefined ? {} : { env }),
    ...(options.url === undefined ? {} : { url: options.url }),
    ...(headers === undefined ? {} : { headers }),
    ...(options.description === undefined ? {} : { description: options.description }),
    ...(exposure === undefined ? {} : { exposure }),
    ...(timeout === undefined ? {} : { timeout }),
    ...(enabled === undefined ? {} : { enabled }),
    ...(roles === undefined ? {} : { roles }),
  };
}

export function parseMcpAddPatch(
  options: McpAddOptions,
  projectId: string | undefined,
): PatchMcpServerRequest {
  const fields = parseMcpAddFields(options, projectId);
  return {
    ...(fields.command !== undefined
      ? { type: "stdio" as const, command: fields.command }
      : fields.url !== undefined
        ? { type: "http" as const, url: fields.url }
        : {}),
    ...(fields.args === undefined ? {} : { args: fields.args }),
    ...(fields.cwd === undefined ? {} : { cwd: fields.cwd }),
    ...(fields.env === undefined ? {} : { env: fields.env }),
    ...(fields.headers === undefined ? {} : { headers: fields.headers }),
    ...(fields.description === undefined ? {} : { description: fields.description }),
    ...(fields.exposure === undefined ? {} : { exposure: fields.exposure }),
    ...(fields.timeout === undefined ? {} : { timeout: fields.timeout }),
    ...(fields.enabled === undefined ? {} : { enabled: fields.enabled }),
    ...(fields.roles === undefined ? {} : { roles: fields.roles }),
  };
}

export function parseMcpAddReplaceConfig(
  options: McpAddOptions,
  projectId: string | undefined,
): McpServerConfigPayload | McpServerEntryInput {
  const fields = parseMcpAddFields(options, projectId);
  const roles =
    fields.roles === undefined
      ? undefined
      : fields.isPartialOverride
        ? fields.roles
        : {
            router: fields.roles.router ?? true,
            worker: fields.roles.worker ?? true,
          };
  const candidate = {
    ...(fields.command === undefined ? {} : { command: fields.command }),
    ...(fields.args === undefined ? {} : { args: fields.args }),
    ...(fields.cwd === undefined ? {} : { cwd: fields.cwd }),
    ...(fields.env === undefined ? {} : { env: fields.env }),
    ...(fields.url === undefined ? {} : { url: fields.url }),
    ...(fields.headers === undefined ? {} : { headers: fields.headers }),
    ...(fields.description === undefined ? {} : { description: fields.description }),
    ...(fields.exposure === undefined ? {} : { exposure: fields.exposure }),
    ...(fields.timeout === undefined ? {} : { timeout: fields.timeout }),
    ...(fields.enabled === undefined ? {} : { enabled: fields.enabled }),
    ...(roles === undefined ? {} : { roles }),
  };
  return projectId === undefined
    ? parseWithSchema(McpServerConfigSchema, candidate, "McpServerConfig")
    : parseWithSchema(McpServerEntryInputSchema, candidate, "McpServerEntryInput");
}
