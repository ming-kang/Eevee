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

export function createCodingToolsExtension(options: CodingToolsOptions = {}) {
  const guard = createWriteGuard();
  const read = createReadTool({ images: options.images ?? lazyPhotonImages() });
  read.subject ??= ({ path }) => ({ path });
  const guardedRead = guard.read(read);
  const readTool = {
    ...guardedRead,
    description: `${guardedRead.description} Use read rather than cat for file contents, with offset and limit for large files.`,
  };
  const guardedWrite = guard.write(createWriteTool());
  const writeTool = {
    ...guardedWrite,
    description: `${guardedWrite.description} Use write for new files or complete rewrites of files you have read.`,
  };
  const guardedEdit = guard.edit(createEditTool());
  const editTool = {
    ...guardedEdit,
    description: `${guardedEdit.description} Include multiple disjoint edits in one call. Batch targeted edits to one file in one call, keeping each oldText match short, unique and non-overlapping.`,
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
