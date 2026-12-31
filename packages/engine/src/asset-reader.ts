import { createHash } from "node:crypto";
import { mkdtempDisposable, open, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import { type BinaryReader, getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { VerifiedInputAsset } from "@eevee/core";
import { AssetAttachmentSchema, validateWithSchema } from "@eevee/protocol";
import { assetPath, originalInfo, unavailable } from "./asset-files.ts";
import {
  IMAGE_HEADER_BYTES,
  imagePreviewPixels,
  MAX_IMAGE_PREVIEW_BYTES,
} from "./attachment-preview.ts";
import { sniffImageMime } from "./conversation-blobs.ts";

const env = new NodeExecutionEnv({ cwd: process.cwd() });
const CHUNK_BYTES = 1024 * 1024;

function directlyReadable(header: Buffer, size: number) {
  const bmp = header.length >= 14 && header.toString("latin1", 0, 2) === "BM" && header.includes(0);
  if (sniffImageMime(header).startsWith("image/") || bmp)
    return size <= MAX_IMAGE_PREVIEW_BYTES && imagePreviewPixels(header) !== undefined;
  if (header.includes(0) || header.toString("ascii", 0, 5) === "%PDF-") return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(header, { stream: size > header.length });
    return true;
  } catch {
    return false;
  }
}

async function verify(
  reader: BinaryReader,
  asset: VerifiedInputAsset,
  context: Context,
  directory?: string,
) {
  await using sink = directory ? await open(join(directory, "pending"), "wx", 0o600) : undefined;
  const digest = createHash("sha256");
  let header = Buffer.alloc(0);
  for (let offset = 0; offset < asset.size; offset += CHUNK_BYTES) {
    const length = Math.min(CHUNK_BYTES, asset.size - offset);
    const bytes = getOrThrow(await reader.read(offset, length, context));
    if (bytes.length !== length) throw unavailable(asset.assetId);
    digest.update(bytes);
    if (sink) await sink.writeFile(bytes);
    else if (!offset) header = Buffer.from(bytes.subarray(0, IMAGE_HEADER_BYTES));
  }
  if (digest.digest("hex") !== asset.sha256) throw unavailable(asset.assetId);
  return header;
}

async function openAsset(
  projectDir: string,
  copies: AsyncDisposableStack,
  asset: VerifiedInputAsset,
  intent: "read" | "local_path",
  context: Context,
) {
  context.abortSignal?.throwIfAborted();
  const { sha256, ...metadata } = asset;
  if (!validateWithSchema(AssetAttachmentSchema, metadata).ok || !/^[a-f0-9]{64}$/.test(sha256))
    throw unavailable(asset.assetId);
  const source = await assetPath(projectDir, asset.assetId);
  const before = await originalInfo(source, asset);
  const reader = getOrThrow(await env.openBinaryReader(source, { noFollow: true }, context));
  let transferred = false;
  await using staging = new AsyncDisposableStack();
  let directory: string | undefined;
  try {
    if (getOrThrow(await reader.info(context)).size !== asset.size)
      throw unavailable(asset.assetId);
    if (intent === "local_path") {
      directory = staging.use(await mkdtempDisposable(join(tmpdir(), "eevee-asset-"))).path;
    }
    const header = await verify(reader, asset, context, directory);
    const after = await originalInfo(source, asset);
    if (
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs
    )
      throw unavailable(asset.assetId);
    context.abortSignal?.throwIfAborted();
    if (!directory) {
      if (!directlyReadable(header, asset.size)) return { kind: "binary" } as const;
      transferred = true;
      return { kind: "preview", reader } as const;
    }
  } finally {
    if (!transferred) await reader.close(BACKGROUND_CONTEXT);
  }
  const extension = extname(asset.name);
  const path = join(directory, `input${/^\.[a-z0-9]{1,16}$/i.test(extension) ? extension : ""}`);
  await rename(join(directory, "pending"), path);
  context.abortSignal?.throwIfAborted();
  copies.use(staging.move());
  return { kind: "workingCopy", path } as const;
}

export function createAssetReader(projectDir: string) {
  const copies = new AsyncDisposableStack();
  const closing = new AbortController();
  const inflight = new Set<Promise<unknown>>();
  let closed: Promise<void> | undefined;
  return {
    async open(asset: VerifiedInputAsset, intent: "read" | "local_path", context: Context) {
      closing.signal.throwIfAborted();
      const task = openAsset(
        projectDir,
        copies,
        asset,
        intent,
        withAbortSignal(closing.signal, context),
      );
      inflight.add(task);
      try {
        return await task;
      } finally {
        inflight.delete(task);
      }
    },
    close() {
      closing.abort();
      closed ??= Promise.allSettled(inflight).then(() => copies.disposeAsync());
      return closed;
    },
  };
}
