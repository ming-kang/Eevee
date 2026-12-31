import { mkdir, rename, rm, statfs } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, type Harness } from "@earendil-works/pi-durable";
import { errorCode } from "@eevee/agent";
import {
  InputAssetDoc,
  matchesInputAsset,
  readInputAsset,
  type VerifiedInputAsset,
} from "@eevee/core";
import {
  type AssetAttachment,
  AssetId,
  MAX_ASSET_BYTES,
  type ProjectId,
  type UploadAssetRequest,
  UploadAssetRequestSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { assetUsage, discardAsset } from "./asset-cleanup.ts";
import {
  assetPath,
  digestUpload,
  exists,
  receiveAsset,
  resolveAssetFile,
  serveAsset,
  verifyAsset,
} from "./asset-files.ts";
import { prepareProjectDirectory, projectPaths } from "./data-dir.ts";
import { EngineError } from "./engine-error.ts";
import type { ProjectOpsDeps } from "./project-ops-deps.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";

export { resolveAssetFile } from "./asset-files.ts";

const AssetIndexDoc = defineDoc<{ last: number }>({
  kind: "eevee.asset-index",
  scope: "session",
  version: 1,
  initial: () => ({ last: 0 }),
  checkpointWhen: () => true,
});

const UploadDoc = defineDocFamily<{ assetId?: AssetId }, null>({
  kind: "eevee.asset-upload",
  scope: "session",
  version: 1,
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
});

async function markReady(harness: Harness, assetId: string) {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(InputAssetDoc, assetId, null);
    if (doc.status !== "sealed") throw new Error("Expected sealed asset");
    doc.status = "ready";
  }, context);
}

async function recoverSealed(harness: Harness, path: string, file: VerifiedInputAsset) {
  const part = `${path}.part`;
  const pending = await exists(part);
  if (pending === (await exists(path))) throw new Error("Missing or conflicting sealed asset");
  await verifyAsset(pending ? part : path, file);
  if (pending) await rename(part, path);
  await markReady(harness, file.assetId);
}

async function resume(
  harness: Harness,
  dir: string,
  file: AssetAttachment,
  stream?: IncomingMessage,
) {
  const record = await harness.snapshot(InputAssetDoc, file.assetId, context);
  if (!record?.file || !matchesInputAsset(record.file, file))
    throw new EngineError("idempotency_mismatch", "Upload request metadata changed");
  if (record.status === "discarding" || record.status === "discarded")
    throw new EngineError("idempotency_mismatch", "Upload has been discarded");
  const path = await assetPath(dir, file.assetId);
  if (record.status === "receiving") {
    if (await exists(path)) throw new Error("Unexpected original for incomplete upload");
    await rm(`${path}.part`, { force: true });
    return false;
  }
  if (!record.sha256) throw new Error("Missing asset digest");
  const verified = { ...file, sha256: record.sha256 };
  if (record.status === "sealed") await recoverSealed(harness, path, verified);
  else if (record.status === "ready" || record.status === "bound")
    await verifyAsset(path, verified);
  else throw new Error("Invalid asset status");
  if (stream && (await digestUpload(stream, file.size)) !== record.sha256)
    throw new EngineError("idempotency_mismatch", "Upload content changed");
  return true;
}

async function reserve(harness: Harness, requestId: string, file: AssetAttachment) {
  await harness.commit(async (tx) => {
    const receipt = await tx.doc(UploadDoc, requestId, null);
    const doc = await tx.doc(InputAssetDoc, file.assetId, null);
    if (receipt.assetId || doc.file) throw new Error("Asset already reserved");
    receipt.assetId = file.assetId;
    doc.file = file;
    doc.status = "receiving";
  }, context);
}

function storageFailure(error: unknown): never {
  switch (errorCode(error)) {
    case "ENOSPC":
    case "EDQUOT":
      throw new EngineError("asset_storage_full", "Not enough space to store asset");
    case "EBUSY":
    case "ETXTBSY":
    case "EPERM":
      throw new EngineError("asset_storage_busy", "Asset file is locked");
    default:
      throw error;
  }
}

async function transfer(
  harness: Harness,
  dir: string,
  input: UploadAssetRequest,
  stream?: IncomingMessage,
) {
  const { requestId, name, mimeType, size } = input;
  const prior = (await harness.snapshot(UploadDoc, requestId, context))?.assetId;
  if (!prior && !stream) return;
  const assetId =
    prior ??
    (await harness.commit(async (tx) => {
      const index = await tx.doc(AssetIndexDoc);
      return AssetId.from(++index.last);
    }, context));
  const file: AssetAttachment = { kind: "asset", assetId, name, mimeType, size };
  const root = join(dir, "assets");
  if (prior && (await resume(harness, dir, file, stream))) return file;
  if (!stream) return;
  const path = await assetPath(dir, assetId, !prior);
  const space = await statfs(root);
  if (space.bavail * space.bsize < size)
    throw new EngineError("asset_storage_full", "Not enough space to store asset");
  if (!prior) {
    await mkdir(join(root, assetId), { mode: 0o700 });
    await reserve(harness, requestId, file);
  }
  const part = `${path}.part`;
  const sha256 = await receiveAsset(stream, part, size);
  await harness.commit(async (tx) => {
    const doc = await tx.doc(InputAssetDoc, assetId, null);
    if (doc.status !== "receiving") throw new Error("Expected receiving asset");
    doc.sha256 = sha256;
    doc.status = "sealed";
  }, context);
  if (await exists(path)) throw new Error("Unexpected original for sealed upload");
  await rename(part, path);
  await markReady(harness, assetId);
  return file;
}

export function createProjectAssets({ pool, layout }: ProjectOpsDeps) {
  const queue = new KeyedSerialQueue();
  const dir = (id: ProjectId) => projectPaths(layout, id).dir;
  function run(id: ProjectId, input: UploadAssetRequest, stream?: IncomingMessage) {
    if (input.size > MAX_ASSET_BYTES)
      throw new EngineError("attachment_too_large", "Upload too large", {
        params: { name: input.name, limitMb: MAX_ASSET_BYTES / 1_000_000 },
      });
    if (!validateWithSchema(UploadAssetRequestSchema, input).ok)
      throw new EngineError("invalid_request", "Invalid upload metadata");
    const length = stream?.headers["content-length"];
    if (length !== undefined && Number(length) !== input.size)
      throw new EngineError("invalid_request", "Upload length mismatch");
    return queue.enqueue(`${id}/${input.requestId}`, () =>
      pool.withProject(id, ({ harness }) =>
        transfer(harness, dir(id), input, stream).catch(storageFailure),
      ),
    );
  }
  return {
    usage(id: ProjectId) {
      return pool.withProject(id, ({ harness }) =>
        assetUsage(harness, prepareProjectDirectory(layout, id).dir),
      );
    },
    discard(id: ProjectId, assetId: string) {
      return queue.enqueue(`${id}/discard/${assetId}`, () =>
        pool.withProject(id, ({ harness }) =>
          discardAsset(harness, prepareProjectDirectory(layout, id).dir, assetId).catch(
            storageFailure,
          ),
        ),
      );
    },
    async upload(
      id: ProjectId,
      input: UploadAssetRequest,
      stream: IncomingMessage,
    ): Promise<AssetAttachment> {
      const result = await run(id, input, stream);
      if (!result) throw new Error("Missing upload receipt");
      return result;
    },
    async lookup(id: ProjectId, input: UploadAssetRequest) {
      return run(id, input);
    },
    resolve(id: ProjectId, asset: AssetAttachment) {
      return pool.withProject(id, async ({ harness }) => {
        const file = await readInputAsset(harness, asset.assetId, context, "uploaded");
        if (!matchesInputAsset(file, asset))
          throw new EngineError("attachment_invalid", "Asset metadata mismatch", {
            params: { name: asset.name },
          });
        return resolveAssetFile(dir(id), file);
      });
    },
    serve(id: ProjectId, assetId: string, res: ServerResponse) {
      return pool.withProject(id, async ({ harness }) =>
        serveAsset(dir(id), await readInputAsset(harness, assetId, context, "uploaded"), res),
      );
    },
  };
}
