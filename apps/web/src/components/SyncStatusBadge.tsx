import { CheckIcon } from "@earendil-works/elanor-icons-react";
import type { SyncStatus } from "../lib/auto-save.ts";
import { useI18n } from "../lib/i18n.ts";

export function SyncStatusBadge({ status }: { readonly status: SyncStatus }) {
  const { t } = useI18n();
  if (status === "idle" || status === "error") return null;

  return (
    <span className="ev-sync-status" data-status={status} role="status" aria-live="polite">
      {status === "saving" ? (
        <>
          <span className="ev-dot" data-stage="working" aria-hidden="true" />
          <span>{t("common.saving")}</span>
        </>
      ) : (
        <>
          <CheckIcon width={13} height={13} aria-hidden="true" />
          <span>{t("common.saved")}</span>
        </>
      )}
    </span>
  );
}
