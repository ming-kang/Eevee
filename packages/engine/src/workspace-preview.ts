import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { EngineError } from "./engine-error.ts";
import { mimeForPath, resolveInsideWorkspace } from "./workspace-files.ts";

const PREVIEW_TYPES = new Set([
  "text/plain",
  "text/html",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "application/pdf",
  "image/avif",
  "image/bmp",
  "image/gif",
  "image/x-icon",
  "image/jpeg",
  "image/png",
  "image/svg+xml",
  "image/webp",
]);

export async function serveWorkspaceFile(
  res: ServerResponse,
  workspaces: readonly string[],
  query: URLSearchParams,
): Promise<void> {
  const workspace = query.get("workspace");
  const relPath = query.get("relPath");
  if (workspace === null || !/^\d+$/.test(workspace) || relPath === null) {
    throw new EngineError(400, "invalid_request", "workspace index and relPath are required");
  }
  const root = workspaces[Number(workspace)];
  if (root === undefined)
    throw new EngineError(400, "invalid_workspace", "Unknown workspace index");
  const path = await resolveInsideWorkspace(root, relPath);
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(() => {
    throw new EngineError(404, "file_not_found", "Workspace file is unavailable");
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new EngineError(400, "invalid_path", "Workspace path is not a file");
    const mime = mimeForPath(path);
    const preview = PREVIEW_TYPES.has(mime);
    res.writeHead(200, {
      "Content-Type": preview ? mime : "application/octet-stream",
      "Content-Length": stat.size,
      "Content-Disposition": preview ? "inline" : "attachment",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...(mime === "image/svg+xml"
        ? { "Content-Security-Policy": "sandbox; default-src 'none'" }
        : {}),
      ...(mime === "text/html"
        ? {
            "Content-Security-Policy":
              "sandbox allow-scripts allow-forms allow-modals allow-downloads; default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; base-uri 'none'",
            "Referrer-Policy": "no-referrer",
          }
        : {}),
    });
    await pipeline(file.createReadStream({ autoClose: false }), res);
  } finally {
    await file.close();
  }
}
