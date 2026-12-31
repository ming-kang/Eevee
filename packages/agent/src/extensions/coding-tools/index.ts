import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import {
  type BashToolOptions,
  createBashTool,
  createEditTool,
  createPowerShellTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
  type PowerShellToolOptions,
} from "@earendil-works/pi-durable/tools";
import type { Workspace } from "@eevee/protocol";
import { AGENT_EXTENSIONS } from "../index.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { lsTool } from "./ls.ts";
import { createWriteGuard } from "./write-guard.ts";

type CodingToolsOptions = {
  readonly images?: ImageProcessor;
  readonly bash?: BashToolOptions;
  readonly powerShell?: boolean | PowerShellToolOptions;
  readonly searchTools?: boolean;
  readonly workspaces?: () => readonly Workspace[];
  readonly onFileWritten?: (path: string) => void;
};

function lazyPhotonImages(): ImageProcessor {
  let pending: Promise<ImageProcessor> | undefined;
  const load = () => {
    pending ??= createNodePhotonImages();
    return pending;
  };
  return {
    prepare: async (bytes, mimeType, limits) => (await load()).prepare(bytes, mimeType, limits),
  };
}

export function createFileReader(images?: ImageProcessor): ReturnType<typeof createReadTool> {
  const read = createReadTool({ images });
  return {
    ...read,
    async execute(args, api, context) {
      const result = await read.execute(args, api, context);
      if (result.kind) return result;
      const cut = result.details?.truncation;
      if (!cut?.firstLineExceedsLimit) return result;
      return {
        ...result,
        diagnostics: [
          {
            severity: "warn",
            code: "truncated",
            message: `Line ${args.offset ?? 1} exceeds the preview limit. Only its first ${cut.outputBytes} bytes are shown.`,
          },
        ],
      };
    },
  };
}

export function createCodingToolsExtension(options: CodingToolsOptions = {}) {
  const guard = createWriteGuard(options.workspaces, options.onFileWritten);
  const read = createFileReader(options.images ?? lazyPhotonImages());
  read.subject ??= ({ path }) => ({ path });
  const guardedRead = guard.read(read);
  const readTool = {
    ...guardedRead,
    description: `${guardedRead.description} Use read rather than cat for file contents. Scripts get the text alone, without truncation notices.`,
  };
  const writeTool = guard.write(createWriteTool());
  const guardedEdit = guard.edit(createEditTool());
  const editTool = {
    ...guardedEdit,
    description: `${guardedEdit.description} Batch multiple disjoint edits to the same file in one call.`,
  };
  const bashBase = createBashTool(options.bash);
  const bashTool = {
    ...bashBase,
    description: `${bashBase.description} Use bash for builds, tests, and system commands. Quote paths with spaces, prefer non-interactive commands, and use POSIX shell syntax (/dev/null, not NUL or $null).`,
  };
  const tools: ToolRegistration[] = [readTool, writeTool, editTool, bashTool];
  if (options.powerShell !== undefined && options.powerShell !== false) {
    const powerShellBase = createPowerShellTool(
      options.powerShell === true ? {} : options.powerShell,
    ) as ToolRegistration;
    const powerShellTool: ToolRegistration = {
      ...powerShellBase,
      description: `${powerShellBase.description} Use powershell for PowerShell scripts and Windows-native commands; prefer non-interactive commands. Use PowerShell syntax ($null rather than /dev/null or NUL).`,
    };
    tools.push(powerShellTool);
  }
  if (options.searchTools === true) tools.push(lsTool, findTool, grepTool);
  return defineExtension({
    name: AGENT_EXTENSIONS.codingTools,
    tools,
  });
}

export { findTool, grepTool, lsTool };
