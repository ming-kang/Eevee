import {
  type ToolExecutionResult,
  type ToolRegistration,
  wrapTool,
} from "@earendil-works/pi-durable";
import { createEditTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { errorMessage, exactFileEnv, findTool, grepTool, isRecord, lsTool } from "@eevee/agent";
import {
  type EeveeFileRef,
  formatEeveeRef,
  parseEeveeRef,
  projectFileRoots,
  type Workspace,
  workspaceRoot,
} from "@eevee/protocol";
import type { ProjectConfig } from "../project-config.ts";
import {
  locateWorkspacePath,
  type WorkspaceLocation,
  WorkspacePathError,
} from "../workspace-paths.ts";
import { toolErrorResult } from "./tool-result.ts";

type Config = () => ProjectConfig;

function roots(workspaces: readonly Workspace[]) {
  const entries = workspaces.map(({ key }) =>
    formatEeveeRef({ kind: "file", path: "", workspace: key }),
  );
  const text = workspaces.map(({ path }, i) => `${entries[i]}: ${path}`).join("\n");
  return {
    output: [{ type: "text" as const, text }],
    structuredOutput: { entries, truncated: false },
  };
}

export async function locateToolPath(config: Config, ref: EeveeFileRef, tool: string) {
  const { path, workspace } = ref;
  if (ref.heading !== undefined || ref.diff || (tool !== "read" && ref.start !== undefined)) {
    const plain = formatEeveeRef({ kind: "file", path, workspace });
    throw new Error(
      `${tool} cannot open diffs, heading anchors or this view. Use ${plain} instead.`,
    );
  }
  const intent =
    tool === "ls" || tool === "find"
      ? "directory"
      : tool === "write" && workspace
        ? "create"
        : "existing";
  const location = await locateWorkspacePath(projectFileRoots(config()), ref, { intent }).catch(
    (error: unknown) => {
      if (
        tool === "write" &&
        !workspace &&
        error instanceof WorkspacePathError &&
        error.code === "file_not_found"
      ) {
        throw new Error(`${error.message} To create a file, specify ?workspace=<key>.`);
      }
      throw error;
    },
  );
  const base = formatEeveeRef({ kind: "file", ...location.target });
  if (location.stats?.isDirectory() && (tool === "read" || tool === "edit" || tool === "write")) {
    throw new Error(`Not a file: ${base}. Use ls to list the directory.`);
  }
  checkBinding(config, location);
  return { ...location, base };
}

function checkBinding(config: Config, { target, binding }: WorkspaceLocation) {
  if (workspaceRoot(projectFileRoots(config()), target.workspace)?.binding !== binding) {
    throw new Error("Workspace binding changed. Check the project roots and read the file again.");
  }
}

async function checkWrite(config: Config, location: WorkspaceLocation) {
  const current = await locateWorkspacePath(projectFileRoots(config()), location.target, {
    intent: location.stats ? "existing" : "create",
  });
  checkBinding(config, location);
  if (
    current.nativePath !== location.nativePath ||
    !!current.stats !== !!location.stats ||
    current.stats?.isDirectory()
  ) {
    throw new Error("Workspace target changed. Read the file again.");
  }
}

function withBase(result: ToolExecutionResult, base: string): ToolExecutionResult {
  const structured = result.structuredOutput;
  return {
    ...result,
    output: [{ type: "text", text: `Base: ${base}` }, ...(result.output ?? [])],
    ...(structured && typeof structured === "object" && !Array.isArray(structured)
      ? { structuredOutput: { ...structured, base } }
      : {}),
  };
}

function wrapPathTool(tool: ToolRegistration, config: Config) {
  const mutation = tool.name === "write" || tool.name === "edit";
  const hint = mutation
    ? "Use a workspace file link without a view. New workspace links require ?workspace=<key>."
    : "Workspace links return a base for relative results.";
  return wrapTool(tool, (base) => ({
    ...base,
    description: `${base.description} ${hint}${tool.name === "ls" ? " List project roots with path 'eevee:'." : ""}`,
    async execute(args, api, context) {
      if (!isRecord(args) || typeof args.path !== "string" || !args.path.startsWith("eevee:")) {
        return base.execute(args, api, context);
      }
      if (tool.name === "ls" && args.path === "eevee:") return roots(projectFileRoots(config()));
      const ref = parseEeveeRef(args.path);
      if (ref?.kind !== "file")
        return toolErrorResult(
          `${tool.name} requires a workspace path. Project documents and attachments are read-only.`,
        );
      try {
        const location = await locateToolPath(config, ref, tool.name);
        const { nativePath } = location;
        const env =
          mutation && api.env
            ? exactFileEnv(api.env, nativePath, () => checkWrite(config, location))
            : api.env;
        const result = await base.execute({ ...args, path: nativePath }, { ...api, env }, context);
        if (result.kind || result.isError) return result;
        if (!mutation) return withBase(result, location.base);
        return { ...result, output: [{ type: "text", text: `Updated ${location.base}` }] };
      } catch (error) {
        return toolErrorResult(errorMessage(error));
      }
    },
  }));
}

export function workspaceToolWraps(config: Config) {
  return [lsTool, findTool, grepTool, createWriteTool(), createEditTool()].map((tool) =>
    wrapPathTool(tool, config),
  );
}
