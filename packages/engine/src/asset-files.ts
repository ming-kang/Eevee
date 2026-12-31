import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { VerifiedInputAsset } from "@eevee/core";
import { AssetIdSchema, validateWithSchema } from "@eevee/protocol";
import { sniffImageMime } from "./conversation-blobs.ts";
import { EngineError } from "./engine-error.ts";

export async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function unavailable(id: string) {
  return new EngineError("file_not_found", "Asset original unavailable", {
    params: { path: `eevee:asset/${id}` },
  });
}

async function checkDirectory(path: string, id: string) {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isDirectory()) throw unavailable(id);
}

export async function assetRoot(dir: string, creating = false) {
  const root = join(dir, "assets");
  await checkDirectory(dir, "assets");
  if (creating)
    await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  if (!creating && !(await exists(root))) return;
  await checkDirectory(root, "assets");
  return root;
}

export async function assetPath(dir: string, id: string, creating = false) {
  if (!validateWithSchema(AssetIdSchema, id).ok)
    throw new EngineError("invalid_request", "Invalid asset ID");
  const root = await assetRoot(dir, creating);
  if (!root) throw unavailable(id);
  const folder = join(root, id);
  if (!creating) await checkDirectory(folder, id);
  return join(folder, "original");
}

export async function digestUpload(stream: IncomingMessage, expected: number, sink?: FileHandle) {
  const hash = createHash("sha256");
  let length = 0;
  try {
    for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > expected)
        throw new EngineError("invalid_request", "Upload exceeds declared length");
      hash.update(chunk);
      if (sink) await sink.writeFile(chunk);
    }
  } catch (error) {
    if (!stream.destroyed || stream.complete) throw error;
  }
  if (!stream.complete || length !== expected)
    throw new EngineError("invalid_request", "Incomplete upload");
  return hash.digest("hex");
}

export async function receiveAsset(stream: IncomingMessage, part: string, expected: number) {
  const handle = await open(part, "wx", 0o600);
  try {
    await using sink = handle;
    const digest = await digestUpload(stream, expected, sink);
    await sink.sync();
    return digest;
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}

export async function originalInfo(path: string, file: VerifiedInputAsset) {
  const info = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!info?.isFile() || info.nlink !== 1n || info.size !== BigInt(file.size))
    throw unavailable(file.assetId);
  return info;
}

async function openVerified(path: string, file: VerifiedInputAsset) {
  const missing = unavailable(file.assetId);
  await originalInfo(path, file);
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    if (hash.digest("hex") !== file.sha256) throw missing;
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function verifyAsset(path: string, file: VerifiedInputAsset) {
  await (await openVerified(path, file)).close();
}

export async function resolveAssetFile(dir: string, file: VerifiedInputAsset) {
  const path = await assetPath(dir, file.assetId);
  await verifyAsset(path, file);
  return path;
}

export async function serveAsset(dir: string, file: VerifiedInputAsset, res: ServerResponse) {
  await using handle = await openVerified(await assetPath(dir, file.assetId), file);
  const header = Buffer.alloc(12);
  await handle.read(header, 0, header.length, 0);
  const type = sniffImageMime(header);
  const disposition = type.startsWith("image/") ? "inline" : "attachment";
  const name = encodeURIComponent(file.name.toWellFormed().replaceAll(/[\\/]/g, "_")).replaceAll(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16)}`,
  );
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": file.size,
    "Content-Disposition": `${disposition}; filename*=UTF-8''${name}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, no-store",
  });
  await pipeline(handle.createReadStream({ start: 0 }), res);
}
