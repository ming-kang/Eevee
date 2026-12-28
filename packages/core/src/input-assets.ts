import type { Context } from "@earendil-works/chord/context";
import {
  type DocumentReader,
  defineDocFamily,
  type Harness,
  type SubmissionId,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  type AssetAttachment,
  AssetIdSchema,
  type MessageAttachment,
  validateWithSchema,
} from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import { visibleRouterInput } from "./history/visibility.ts";

export type VerifiedInputAsset = AssetAttachment & { sha256: string };

type AssetRecord = {
  file?: AssetAttachment;
  status?: "receiving" | "sealed" | "ready" | "bound" | "discarding" | "discarded";
  sha256?: string;
  submissions?: SubmissionId[];
};

export const InputAssetDoc = defineDocFamily<AssetRecord, null>({
  kind: "eevee.input-asset",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
});

export function matchesInputAsset(a: AssetAttachment, b: AssetAttachment): boolean {
  return (
    a.assetId === b.assetId && a.size === b.size && a.name === b.name && a.mimeType === b.mimeType
  );
}

function unavailable(assetId: string) {
  return new ProjectError("file_not_found", "Input asset unavailable", {
    params: { path: `eevee:asset/${assetId}` },
  });
}

function assetRecord(reader: Pick<DocumentReader, "snapshot">, assetId: string, context: Context) {
  if (!validateWithSchema(AssetIdSchema, assetId).ok) throw unavailable(assetId);
  return reader.snapshot(InputAssetDoc, assetId, context);
}

function available(
  record: AssetRecord | undefined,
  assetId: string,
  boundOnly: boolean,
): VerifiedInputAsset {
  if (
    !record?.file ||
    record.file.assetId !== assetId ||
    !record.sha256 ||
    !(record.status === "bound" || (!boundOnly && record.status === "ready"))
  )
    throw unavailable(assetId);
  return { ...record.file, sha256: record.sha256 };
}

export async function readInputAsset(
  reader: DocumentReader,
  assetId: string,
  context: Context,
  visibility: "uploaded" | "bound",
): Promise<VerifiedInputAsset> {
  return available(await assetRecord(reader, assetId, context), assetId, visibility === "bound");
}

export async function visibleInputAsset(
  reader: Pick<Harness, "commit" | "snapshot">,
  assetId: string,
  context: Context,
) {
  const record = await assetRecord(reader, assetId, context);
  const asset = available(record, assetId, true);
  return reader.commit(async (tx) => {
    for (const id of record?.submissions?.toReversed() ?? []) {
      const visible = await visibleRouterInput(tx, await tx.submission(id));
      if (!visible) continue;
      const { files, attachments } = visible.input;
      if ((files ?? attachments)?.some((file) => file.kind === "asset" && file.assetId === assetId))
        return asset;
    }
    throw unavailable(assetId);
  }, context);
}

export async function bindInputAssets(
  tx: Tx,
  files: readonly MessageAttachment[],
  submissionId: SubmissionId,
): Promise<void> {
  for (const file of files) {
    if (file.kind !== "asset") continue;
    const record = await tx.doc(InputAssetDoc, file.assetId, null);
    if (!matchesInputAsset(available(record, file.assetId, false), file))
      throw new ProjectError("attachment_invalid", "Input asset metadata mismatch", {
        params: { name: file.name },
      });
    record.status = "bound";
    if (!record.submissions) record.submissions = [submissionId];
    else if (record.submissions.at(-1) !== submissionId) record.submissions.push(submissionId);
  }
}
