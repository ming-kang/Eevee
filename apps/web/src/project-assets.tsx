import {
  type AssetAttachment,
  assetUrl,
  type ProjectAssetUsage,
  type ProjectId,
} from "@eevee/protocol";
import { Download, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "./api.ts";
import { formatBytes } from "./document-text.ts";
import { routerDraftKey } from "./drafts.ts";
import { type Problem, ProblemError, toProblem } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { assetDeletionBlock } from "./project-assets-core.ts";
import { ConfirmDialog, ErrorLine, Loading } from "./ui.tsx";
import { useDraft } from "./use-draft.ts";

type Props = { projectId: ProjectId };

export function ProjectAssets({ projectId }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">{t("Uploaded files")}</summary>
      {open && <AssetList key={projectId} projectId={projectId} />}
    </details>
  );
}

function AssetList({ projectId }: Props) {
  const { t } = useI18n();
  const draft = useDraft(routerDraftKey(projectId));
  const [usage, setUsage] = useState<ProjectAssetUsage>();
  const [error, setError] = useState<Problem>();
  const [pending, setPending] = useState<AssetAttachment>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    void revision;
    const controller = new AbortController();
    const { signal } = controller;
    api.projectAssetUsage(projectId, signal).then(
      (data) => {
        if (!signal.aborted) setUsage(data);
      },
      (cause) => {
        if (!signal.aborted) setError(toProblem(cause));
      },
    );
    return () => controller.abort();
  }, [projectId, revision]);

  if (!usage && !error) return <Loading />;
  return (
    <div className="mt-2 grid gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {usage && (
          <span>
            {t("Sent, queued or returned: {count} · {size}", {
              count: usage.boundCount,
              size: formatBytes(usage.boundBytes),
            })}
          </span>
        )}
        <button
          type="button"
          className="button ml-auto"
          onClick={() => {
            setError(undefined);
            setUsage(undefined);
            setRevision((value) => value + 1);
          }}
        >
          {t("Refresh")}
        </button>
      </div>
      <ErrorLine message={error} />
      {usage && (
        <span>
          {t("Unsent: {count} · {size}", {
            count: usage.unbound.length,
            size: formatBytes(usage.unbound.reduce((sum, file) => sum + file.size, 0)),
          })}
        </span>
      )}
      {usage?.unbound.map((file) => {
        const block = assetDeletionBlock(draft, file.assetId);
        return (
          <div key={file.assetId} className="flex items-center gap-2">
            <div className="min-w-0 flex-1 wrap-anywhere">
              <bdi>{file.name}</bdi>
              <div className="text-xs text-muted">
                {formatBytes(file.size)} · {file.assetId.slice(0, 8)}
                {block && ` · ${t(block)}`}
              </div>
            </div>
            <a
              className="icon"
              href={assetUrl(projectId, file.assetId)}
              download={file.name}
              target="_blank"
              rel="noopener"
              aria-label={t("Download file")}
            >
              <Download />
            </a>
            <button
              type="button"
              className="icon"
              disabled={!!block}
              aria-label={t("Delete “{name}”?", { name: file.name })}
              onClick={() => setPending(file)}
            >
              <Trash2 />
            </button>
          </div>
        );
      })}
      {pending && (
        <ConfirmDialog
          title={t("Delete “{name}”?", { name: pending.name })}
          message={
            <>
              {formatBytes(pending.size)} · {pending.assetId.slice(0, 8)}
              <br />
              {t(
                "Deletion is immediate and permanent. Drafts in other windows or browsers may lose this file.",
              )}
            </>
          }
          confirm={t("Delete")}
          onClose={() => setPending(undefined)}
          onConfirm={async () => {
            const block = assetDeletionBlock(draft.store.snapshot(), pending.assetId);
            if (block) throw new ProblemError({ text: block });
            await api.discardProjectAsset(projectId, pending.assetId);
            setUsage(
              (current) =>
                current && {
                  ...current,
                  unbound: current.unbound.filter((file) => file.assetId !== pending.assetId),
                },
            );
            setPending(undefined);
          }}
        />
      )}
    </div>
  );
}
