import { readdir, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { InputAssetDoc, matchesInputAsset, type VerifiedInputAsset } from "@eevee/core";
import {
  AssetAttachmentSchema,
  AssetIdSchema,
  type ProjectAssetUsage,
  validateWithSchema,
} from "@eevee/protocol";
import { assetPath, assetRoot, exists, originalInfo, verifyAsset } from "./asset-files.ts";
import { EngineError } from "./engine-error.ts";

function conflict() {
  return new EngineError("revision_conflict", "Asset is not safe to discard");
}

async function uploadRecord(harness: Harness, id: string) {
  if (!validateWithSchema(AssetIdSchema, id).ok) return;
  const doc = await harness.snapshot(InputAssetDoc, id, context);
  if (
    !doc?.file ||
    doc.file.assetId !== id ||
    !validateWithSchema(AssetAttachmentSchema, doc.file).ok ||
    !doc.sha256 ||
    !/^[a-f0-9]{64}$/.test(doc.sha256)
  )
    return;
  return { doc, file: { ...doc.file, sha256: doc.sha256 } };
}

async function inspect(dir: string, file: VerifiedInputAsset, resuming: boolean) {
  if (resuming) {
    const root = await assetRoot(dir);
    if (!root) throw conflict();
    if (!(await exists(join(root, file.assetId)))) return;
  }
  const path = await assetPath(dir, file.assetId);
  const entries = await readdir(dirname(path));
  if (resuming && entries.length === 0) return { path };
  if (entries.length !== 1 || entries[0] !== "original") throw conflict();
  return { path, info: await originalInfo(path, file) };
}

export async function assetUsage(harness: Harness, dir: string): Promise<ProjectAssetUsage> {
  const usage: ProjectAssetUsage = { boundBytes: 0, boundCount: 0, unbound: [] };
  const root = await assetRoot(dir);
  if (!root) return usage;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const record = await uploadRecord(harness, entry.name);
    if (!record) continue;
    const { doc, file } = record;
    if (doc.status === "bound") {
      usage.boundBytes += file.size;
      usage.boundCount++;
    } else if (
      (doc.status === "ready" || doc.status === "discarding") &&
      !doc.submissions &&
      doc.file
    ) {
      if (await inspect(dir, file, doc.status === "discarding").catch(() => undefined))
        usage.unbound.push(doc.file);
    }
  }
  return usage;
}

export async function discardAsset(
  harness: Harness,
  dir: string,
  id: string,
): Promise<{ ok: true }> {
  const record = await uploadRecord(harness, id);
  if (!record || record.doc.submissions) throw conflict();
  const { doc, file } = record;
  if (doc.status === "discarded") return { ok: true };
  if (doc.status !== "ready" && doc.status !== "discarding") throw conflict();
  const before = await inspect(dir, file, doc.status === "discarding");
  if (before?.info) await verifyAsset(before.path, file);
  const transition = (from: "ready" | "discarding", to: "discarding" | "discarded") =>
    harness.commit(async (tx) => {
      const current = await tx.doc(InputAssetDoc, id, null);
      if (
        current.status !== from ||
        current.submissions ||
        !current.file ||
        !matchesInputAsset(current.file, file) ||
        current.sha256 !== file.sha256
      )
        throw conflict();
      current.status = to;
    }, context);
  await transition(doc.status, "discarding");
  const after = await inspect(dir, file, doc.status === "discarding");
  if (after?.info) {
    const verified = before?.info;
    const current = after.info;
    if (
      !verified ||
      verified.dev !== current.dev ||
      verified.ino !== current.ino ||
      verified.ctimeNs !== current.ctimeNs ||
      verified.mtimeNs !== current.mtimeNs
    )
      throw conflict();
    await unlink(after.path);
  }
  if (after) await rmdir(dirname(after.path));
  await transition("discarding", "discarded");
  return { ok: true };
}
