import { defineTool } from "@earendil-works/pi-durable";
import { bool, obj, str } from "@earendil-works/pi-schema";
import { errorMessage } from "@eevee/agent";
import { parseEeveeRef } from "@eevee/protocol";
import { checkProjectScope, openToolAsset, type ReadDeps } from "./router-read.ts";
import { toolErrorResult, toolResult } from "./tool-result.ts";
import { locateToolPath } from "./workspace-tools.ts";

export function createLocalPathTool({ config, openAsset }: ReadDeps) {
  const assets = openAsset
    ? " For imported files (eevee:a-1) this creates an independent temporary copy of the original. Reuse the returned path until it expires; save results in a workspace."
    : "";
  return defineTool({
    name: "local_path",
    description: `Get a local path for shell commands from a workspace file or directory link without a view. Workspace paths are live, not copies.${assets}`,
    parameters: obj({ path: str({ description: "An eevee: reference without a view" }) }),
    structuredOutputSchema: obj({ path: str(), ref: str(), workingCopy: bool() }),
    async execute({ path }, api, context) {
      try {
        const ref = path.startsWith("eevee:") ? parseEeveeRef(path) : undefined;
        if (ref?.kind === "asset") {
          await checkProjectScope(ref.projectId, api, context);
          const { opened } = await openToolAsset(openAsset, "local_path", ref, api, context);
          if (opened.kind !== "workingCopy") {
            if (opened.kind === "preview") await opened.reader.close(context);
            return toolErrorResult("Working copy unavailable.");
          }
          return toolResult(
            `Working copy: ${opened.path}\nOriginal: ${path} (unchanged). Reuse this path or request a new copy if it expires.`,
            { path: opened.path, ref: path, workingCopy: true },
          );
        }
        if (ref?.kind !== "file")
          return toolErrorResult(
            "Expected a workspace file or directory link, or an imported file. Local paths already work in shell commands.",
          );
        const { nativePath, base } = await locateToolPath(config, ref, "local_path");
        return toolResult(`Path: ${nativePath}\nReference: ${base}`, {
          path: nativePath,
          ref: base,
          workingCopy: false,
        });
      } catch (error) {
        return toolErrorResult(errorMessage(error));
      }
    },
  });
}
