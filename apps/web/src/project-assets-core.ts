import type { Draft } from "./drafts.ts";
import type { LocaleKey } from "./i18n-core.ts";

export function assetDeletionBlock(
  { draft, busy, storageError }: { draft: Draft; busy: boolean; storageError?: string },
  assetId: string,
): LocaleKey | undefined {
  if (busy || storageError) return "Draft not verified";
  for (const content of [draft, draft.paused]) {
    if (content?.attachments.some((item) => item.kind === "asset" && item.assetId === assetId))
      return "Used by this draft";
  }
  return undefined;
}
