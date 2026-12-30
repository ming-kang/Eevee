import { createHmac, hash, randomBytes, randomUUID } from "node:crypto";
import { constants, renameSync, type Stats } from "node:fs";
import { type FileHandle, lstat, open, rm, stat as statFile } from "node:fs/promises";
import type { OutgoingHttpHeaders, ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  type BackgroundTaskRecord,
  MAX_PREVIEW_BYTES,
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

function fileConflict(relPath: string | null) {
  return new EngineError("file_conflict", "Workspace file changed on disk", {
    params: { path: relPath ?? "" },
  });
}

async function snapshotBytes(file: FileHandle, size: number, relPath: string | null) {
  if (size > MAX_PREVIEW_BYTES) throw fileConflict(relPath);
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
    if (!bytesRead) throw fileConflict(relPath);
    offset += bytesRead;
  }
  return bytes;
}

async function sendFileRange(
  res: ServerResponse,
  {
    file,
    stat,
    bytes,
  }: { readonly file: FileHandle; readonly stat: Stats; readonly bytes?: Buffer },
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
    ...(bytes && { "X-File-Sha256": hash("sha256", bytes) }),
    ...(range && { "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}` }),
    "Cache-Control": "no-store",
    "X-File-Mtime": String(stat.mtimeMs),
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  if (bytes || end < 0) {
    res.end(bytes);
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
    snapshot,
    asset,
  }: {
    range?: string | undefined;
    snapshot?: boolean;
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
    const bytes =
      snapshot && !requested && stat.size <= MAX_PREVIEW_BYTES
        ? await snapshotBytes(file, stat.size, relPath)
        : undefined;
    await sendFileRange(res, { file, stat, bytes }, requested, {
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
    !expected?.trim() ||
    !Number.isFinite(Number(expected)) ||
    query.getAll("expectedMtime").length > 1
  ) {
    throw new EngineError("invalid_request", "expectedMtime must be a number");
  }
  const digests = query.getAll("expectedSha256");
  if (digests.length !== 1 || !/^[0-9a-f]{64}$/.test(digests[0] ?? "")) {
    throw new EngineError("invalid_request", "expectedSha256 must be a SHA-256 digest");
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
  if (Number(expected) !== stat.mtimeMs || stat.size > MAX_PREVIEW_BYTES)
    throw fileConflict(relPath);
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
      const disk = await openWorkspaceFile(workspaces(), workspace, relPath, binding);
      try {
        if (
          disk.path !== path ||
          disk.stat.size !== stat.size ||
          hash("sha256", await snapshotBytes(disk.file, disk.stat.size, relPath)) !== digests[0]
        )
          throw fileConflict(relPath);
      } finally {
        await disk.file.close();
      }
      const current = await lstat(path);
      if (
        !current.isFile() ||
        current.mtimeMs !== stat.mtimeMs ||
        current.ctimeMs !== stat.ctimeMs ||
        current.size !== stat.size ||
        current.ino !== stat.ino
      ) {
        throw fileConflict(relPath);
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
