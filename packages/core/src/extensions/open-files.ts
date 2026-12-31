import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import type { BinaryReader } from "@earendil-works/pi-durable/env";
import type { createReadTool } from "@earendil-works/pi-durable/tools";
import { errorCode, exactFileEnv, isRecord, lsTool, readPreview } from "@eevee/agent";
import {
  type EeveeAssetRef,
  type EeveeFileRef,
  formatEeveeRef,
  projectFileRoots,
  workspaceRoot,
} from "@eevee/protocol";
import { type VerifiedInputAsset, visibleInputAsset } from "../input-assets.ts";
import { locateWorkspacePath } from "../workspace-paths.ts";
import type { OpenArgs, OpenDeps } from "./open.ts";
import { toolResult } from "./tool-result.ts";

export type OpenInputAsset = (
  asset: VerifiedInputAsset,
  intent: "content" | "path",
  context: Context,
) => Promise<
  | { kind: "preview"; reader: BinaryReader }
  | { kind: "binary" }
  | { kind: "workingCopy"; path: string }
>;

type FileReader = ReturnType<typeof createReadTool>;

function assetError(error: unknown, path: string, context: Context): Error {
  const code = errorCode(error);
  if (
    context.abortSignal?.aborted ||
    code === "aborted" ||
    code === "ABORT_ERR" ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return new Error("Attachment operation cancelled.");
  }
  switch (code) {
    case "file_not_found":
    case "not_found":
      return new Error(
        `Asset original unavailable: ${path}. Check the attachment or import it again.`,
      );
    case "ENOSPC":
    case "EDQUOT":
      return new Error("Not enough disk space for the working copy. Free space and retry.");
    case "permission_denied":
    case "EACCES":
    case "EPERM":
      return new Error("Attachment storage access denied. Check permissions and retry.");
    default:
      return new Error(`Cannot access ${path}. Check attachment and temporary storage and retry.`);
  }
}

export async function openAssetFile(
  ref: EeveeAssetRef,
  args: OpenArgs,
  openAsset: OpenInputAsset | undefined,
  files: FileReader,
  api: ToolExecutionApi,
  context: Context,
) {
  if (!openAsset) throw new Error("Input asset unavailable.");
  const asset = await visibleInputAsset(api, ref.assetId, context);
  const { offset, limit } = args;
  const path = formatEeveeRef(ref);
  try {
    const opened = await openAsset(asset, args.as ?? "content", context);
    if (opened.kind === "workingCopy") {
      return toolResult(
        `Working copy: ${opened.path}\nOriginal: ${path} (unchanged). Reuse this temporary copy and save results in the project.`,
        { path: opened.path, ref: path, workingCopy: true },
      );
    }
    if (opened.kind === "binary") {
      const text = `${asset.name} (${asset.mimeType}, ${asset.size} bytes) cannot be previewed. Use as: "path" for a temporary working copy.`;
      return { output: [{ type: "text" as const, text }], structuredOutput: text };
    }
    const result = await readPreview(files, opened.reader, { path, offset, limit }, api, context);
    if (result.kind || !result.diagnostics) return result;
    return {
      ...result,
      diagnostics: result.diagnostics.map((item) => ({
        ...item,
        message: item.message.replace(/ Use bash: .*/, ""),
      })),
    };
  } catch (error) {
    if (
      error instanceof Error &&
      /^Offset \d+ is beyond end of file \(\d+ lines total\)$/.test(error.message)
    )
      throw error;
    throw assetError(error, path, context);
  }
}

export async function openLiveFile(
  ref: EeveeFileRef,
  args: OpenArgs,
  config: OpenDeps["config"],
  files: FileReader,
  api: ToolExecutionApi,
  context: Context,
) {
  const { workspace, projectId, path, start, end } = ref;
  const plain = formatEeveeRef({ kind: "file", workspace, projectId, path });
  const paged = args.offset !== undefined || args.limit !== undefined;
  if (ref.heading || ref.diff || (start && (args.as === "path" || paged)))
    throw new Error(
      `Use ${plain} for the file without a view. Diffs and headings are browser views. Line ranges cannot be combined with a path request or pagination.`,
    );
  const location = await locateWorkspacePath(projectFileRoots(config()), ref);
  const { nativePath, binding, stats } = location;
  const checkBinding = () => {
    if (workspaceRoot(projectFileRoots(config()), location.target.workspace)?.binding !== binding)
      throw new Error("Workspace binding changed. Open the reference again.");
  };
  checkBinding();
  if (args.as === "path")
    return toolResult(`Path: ${nativePath}\nReference: ${plain}`, {
      path: nativePath,
      ref: plain,
      workingCopy: false,
    });
  const env = api.env && exactFileEnv(api.env, nativePath);
  if (stats?.isDirectory()) {
    if (start || args.offset !== undefined)
      throw new Error("Directory listings support limit, not line numbers.");
    const result = await lsTool.execute(
      { path: nativePath, limit: args.limit },
      { ...api, env },
      context,
    );
    checkBinding();
    if (result.kind || result.isError || !isRecord(result.structuredOutput)) return result;
    return {
      ...result,
      output: [{ type: "text" as const, text: `Directory: ${plain}` }, ...(result.output ?? [])],
      structuredOutput: { ...result.structuredOutput, ref: plain },
    };
  }
  const range = start
    ? { offset: start, limit: (end ?? start) - start + 1 }
    : { offset: args.offset, limit: args.limit };
  const result = await files.execute({ path: nativePath, ...range }, { ...api, env }, context);
  checkBinding();
  if (result.kind || result.isError) return result;
  return filePreview(result, plain, !!start, paged);
}

function filePreview(
  result: ToolExecutionResult,
  ref: string,
  range: boolean,
  paged: boolean,
): ToolExecutionResult {
  if ((range || paged) && result.output?.some((part) => part.type === "image"))
    throw new Error("Images have no lines.");
  const details = isRecord(result.details) ? result.details : {};
  return {
    ...result,
    details: { ...details, fileRef: ref },
    ...(range &&
      result.diagnostics && {
        diagnostics: result.diagnostics.map((item) => ({
          ...item,
          message: item.message.replace("Use offset=", `Use ${ref} with offset=`),
        })),
      }),
  };
}
