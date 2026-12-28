import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants, renameSync, type Stats } from "node:fs";
import { type FileHandle, lstat, open, rm, stat as statFile } from "node:fs/promises";
import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  type BackgroundTaskRecord,
  mimeForFilename,
  type ProjectId,
  type Workspace,
  type WriteWorkspaceFileResponse,
} from "@eevee/protocol";
import { EngineError } from "./engine-error.ts";
import {
  fileNotFound,
  outsideWorkspace,
  requireWorkspace,
  resolveInsideWorkspace,
} from "./workspace-files.ts";
import { readCommittedFile } from "./workspace-git.ts";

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
  "audio/aac",
  "audio/flac",
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "video/mp4",
  "video/ogg",
  "video/quicktime",
  "video/webm",
]);

function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | undefined {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "") ?? [];
  if (first === undefined || last === undefined || (first === "" && last === "")) return;
  const start = first === "" ? Math.max(0, size - Number(last)) : Number(first);
  const end = first === "" || last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (first !== "" && last !== "" && Number(last) < Number(first)) return;
  return start > end ? "unsatisfiable" : { start, end };
}

// Sandboxed pages send `Origin: null`, so an unguessable path authorizes their requests.
const serveSecret = randomBytes(32);
const sandbox = "sandbox allow-scripts allow-forms allow-modals allow-downloads";

async function openWorkspaceFile(
  workspaces: readonly Workspace[],
  workspace: string | null,
  relPath: string | null,
  binding?: number,
) {
  if (workspace === null || relPath === null) {
    throw new EngineError("invalid_request", "workspace and relPath are required");
  }
  if (relPath.split(/[/\\]/).includes("..")) {
    throw outsideWorkspace("Invalid workspace file path", relPath);
  }
  const root = requireWorkspace(workspaces, workspace);
  if (binding !== undefined && binding !== root.binding) throw bindingConflict();
  const path = await resolveInsideWorkspace(root.path, relPath);
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch(() => {
    throw fileNotFound(relPath);
  });
  try {
    const stat = await file.stat();
    if (!stat.isFile())
      throw new EngineError("not_a_file", "Workspace path is not a file", {
        params: { path: relPath },
      });
    return { root, path, stat, file };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function workspaceServeCapability(projectId: ProjectId, root: Workspace) {
  return (
    "~" +
    createHmac("sha256", serveSecret)
      .update(JSON.stringify([projectId, root.key, root.path, root.binding]))
      .digest("hex")
  );
}

async function sendFileRange(
  res: ServerResponse,
  { file, stat }: { readonly file: FileHandle; readonly stat: Stats },
  requested: string | undefined,
  headers: OutgoingHttpHeaders,
): Promise<void> {
  const range = parseByteRange(requested, stat.size);
  if (range === "unsatisfiable") {
    res.writeHead(416, {
      "Content-Range": `bytes */${stat.size}`,
      "Cache-Control": "no-store",
      "X-File-Mtime": String(stat.mtimeMs),
    });
    res.end();
    return;
  }
  const end = range ? range.end : stat.size - 1;
  res.writeHead(range ? 206 : 200, {
    "Content-Length": range ? range.end - range.start + 1 : stat.size,
    "Accept-Ranges": "bytes",
    ...(range && { "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}` }),
    "Cache-Control": "no-store",
    "X-File-Mtime": String(stat.mtimeMs),
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  if (end < 0) {
    res.end();
    return;
  }
  await pipeline(file.createReadStream({ autoClose: false, start: range?.start ?? 0, end }), res);
}

export async function serveWorkspaceFile(
  res: ServerResponse,
  workspaces: readonly Workspace[],
  workspace: string | null,
  relPath: string | null,
  {
    range: requested,
    asset,
  }: {
    range?: string | undefined;
    asset?: { scope: string; authorized: boolean; crossSite: boolean };
  } = {},
): Promise<void> {
  if (asset?.crossSite && !asset.authorized) {
    throw new EngineError("cross_origin", "Cross-origin request rejected");
  }
  const { file, path, stat } = await openWorkspaceFile(workspaces, workspace, relPath);
  try {
    const mime = mimeForFilename(basename(path));
    if (mime === "text/html" && asset && !asset.authorized) {
      const suffix = relPath?.split("/").map(encodeURIComponent).join("/");
      res.writeHead(302, {
        Location: `${new URL(asset.scope).pathname}${suffix}`,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end();
      return;
    }
    const preview =
      PREVIEW_TYPES.has(mime) || (asset !== undefined && mime !== "application/octet-stream");
    const sources = asset ? ` ${asset.scope}` : "";
    await sendFileRange(res, { file, stat }, requested, {
      "Content-Type": preview ? mime : "application/octet-stream",
      "Content-Disposition": preview ? "inline" : "attachment",
      ...(asset?.authorized ? { "Access-Control-Allow-Origin": "null" } : {}),
      ...(mime === "image/svg+xml" || (asset !== undefined && mime !== "text/html")
        ? { "Content-Security-Policy": "sandbox; default-src 'none'" }
        : {}),
      ...(mime === "text/html"
        ? {
            "Content-Security-Policy": [
              sandbox,
              "default-src 'none'",
              `script-src 'unsafe-inline' blob:${sources}`,
              `style-src 'unsafe-inline'${sources}`,
              `img-src data: blob:${sources}`,
              `font-src data:${sources}`,
              `media-src data: blob:${sources}`,
              ...(asset
                ? [`connect-src${sources}`, `form-action${sources}`, "frame-ancestors 'self'"]
                : []),
              "base-uri 'none'",
            ].join("; "),
            "Referrer-Policy": "no-referrer",
          }
        : {}),
    });
  } finally {
    await file.close();
  }
}

export async function serveTaskLog(
  res: ServerResponse,
  { id, logPath }: Pick<BackgroundTaskRecord, "id" | "logPath">,
  range: string | undefined,
): Promise<void> {
  const file = logPath === undefined ? undefined : await open(logPath).catch(() => undefined);
  if (!file) throw new EngineError("log_unavailable", `No log is kept for task ${id}`);
  try {
    await sendFileRange(res, { file, stat: await file.stat() }, range, {
      "Content-Type": "text/plain",
      "Content-Disposition": `attachment; filename="${id}.log"`,
    });
  } finally {
    await file.close();
  }
}

export async function serveCommittedImage(
  res: ServerResponse,
  workspaces: readonly Workspace[],
  workspace: string | null,
  relPath: string | null,
): Promise<void> {
  const root = requireWorkspace(workspaces, workspace ?? "");
  const mime = mimeForFilename(basename(relPath ?? ""));
  if (relPath === null || !mime.startsWith("image/"))
    throw new EngineError("invalid_request", "Only committed images can be previewed");
  const data = await readCommittedFile(root.path, relPath);
  res.writeHead(200, {
    "Content-Type": PREVIEW_TYPES.has(mime) ? mime : "application/octet-stream",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
  });
  res.end(data);
}

const writeLocks = new Map<string, Promise<unknown>>();

async function withWriteLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  const previous = writeLocks.get(key) ?? Promise.resolve();
  const current = previous.then(fn, fn);
  writeLocks.set(key, current);
  try {
    return await current;
  } finally {
    if (writeLocks.get(key) === current) writeLocks.delete(key);
  }
}

function bindingConflict() {
  return new EngineError("revision_conflict", "Workspace location changed");
}

export async function writeWorkspaceFile(
  workspaces: () => readonly Workspace[],
  query: URLSearchParams,
  body: Buffer,
  ifMatch?: string,
): Promise<WriteWorkspaceFileResponse> {
  const bindings = query.getAll("binding");
  const binding = Number(bindings[0]);
  if (
    bindings.length !== 1 ||
    !Number.isSafeInteger(binding) ||
    binding < 1 ||
    String(binding) !== bindings[0]
  ) {
    throw new EngineError("invalid_request", "binding must be a positive integer");
  }
  const expected = query.get("expectedMtime") ?? ifMatch?.replace(/^"([^"]+)"$/, "$1");
  if (
    expected !== null &&
    expected !== undefined &&
    (!expected.trim() || !Number.isFinite(Number(expected)))
  ) {
    throw new EngineError("invalid_request", "expectedMtime must be a number");
  }
  const workspace = query.get("workspace");
  const relPath = query.get("relPath");
  const { file, root, path, stat } = await openWorkspaceFile(
    workspaces(),
    workspace,
    relPath,
    binding,
  );
  await file.close();
  const conflict = () =>
    new EngineError("file_conflict", "Workspace file changed on disk", {
      params: { path: relPath ?? "" },
    });
  const guarded = expected !== undefined && expected !== null;
  if (guarded && Number(expected) !== stat.mtimeMs) throw conflict();
  const temporary = join(dirname(path), `.eevee-write-${randomUUID()}.tmp`);
  const output = await open(temporary, "wx", stat.mode & 0o777);
  try {
    try {
      await output.writeFile(body);
      if (process.platform !== "win32") await output.chmod(stat.mode & 0o777);
    } finally {
      await output.close();
    }
    return await withWriteLock(path, async () => {
      if ((await resolveInsideWorkspace(root.path, relPath ?? "")) !== path) throw conflict();
      const current = await lstat(path);
      if (
        !current.isFile() ||
        (guarded &&
          (current.mtimeMs !== stat.mtimeMs ||
            current.ctimeMs !== stat.ctimeMs ||
            current.ino !== stat.ino))
      ) {
        throw conflict();
      }
      const latest = requireWorkspace(workspaces(), root.key);
      if (latest.path !== root.path || latest.binding !== binding) throw bindingConflict();
      // No project update can run between the last binding check and replacement.
      renameSync(temporary, path);
      const updated = await statFile(path);
      return { size: updated.size, mtimeMs: updated.mtimeMs };
    });
  } finally {
    await rm(temporary, { force: true });
  }
}
