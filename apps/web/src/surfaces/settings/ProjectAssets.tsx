import { type AssetAttachment, assetUrl, type ProjectId } from "@eevee/protocol";
import { Download, Trash2 } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { draftStore } from "../../composer/draft-store.ts";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { Button, ErrorBanner, IconButton, pushToast, Spinner } from "../../ui/index.ts";
import { Confirm, useTask } from "./forms.tsx";
import { useLabels } from "./labels.ts";
import { assetBlock } from "./project.ts";
import { useProjectLabels } from "./project-labels.ts";

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function AssetList({ projectId }: { projectId: ProjectId }) {
  const t = useLabels();
  const p = useProjectLabels();
  const store = draftStore(projectId);
  const state = useSyncExternalStore(store.subscribe, store.snapshot);
  const [pending, setPending] = useState<AssetAttachment>();
  const { data, refresh, error, loading } = useQuery(`assets:${projectId}`, true, (signal) =>
    client.projectAssetUsage(projectId, signal),
  );
  const task = useTask();
  if (error != null) return <ErrorBanner error={error} onRetry={refresh} />;
  if (!data) return <Spinner />;
  const pendingBlock = pending && assetBlock(state, pending.assetId);
  const remove = (file: AssetAttachment) =>
    void task.run(async () => {
      const reason = assetBlock(store.snapshot(), file.assetId);
      if (reason) throw new Error(p[reason]);
      await client.discardProjectAsset(projectId, file.assetId);
      setPending(undefined);
      refresh();
      pushToast({ title: p.deleted, tone: "success" });
    });
  return (
    <>
      <div className="st-row">
        <div>
          <div>
            {p.bound} · {data.boundCount} · {size(data.boundBytes)}
          </div>
          <div>
            {p.unbound} · {data.unbound.length} ·{" "}
            {size(data.unbound.reduce((total, file) => total + file.size, 0))}
          </div>
        </div>
        <Button variant="outline" size="sm" loading={loading} onClick={refresh}>
          {t.refresh}
        </Button>
      </div>
      {data.unbound.map((file) => {
        const reason = assetBlock(state, file.assetId);
        return (
          <div key={file.assetId} className="st-asset">
            <div>
              <bdi>{file.name}</bdi>
              <div className="st-note">
                {size(file.size)} · {file.assetId.slice(0, 8)}
                {reason && ` · ${p[reason]}`}
              </div>
            </div>
            <a
              href={assetUrl(projectId, file.assetId)}
              download={file.name}
              rel="noopener"
              target="_blank"
              aria-label={`${p.download} ${file.name}`}
              title={p.download}
            >
              <Download size={15} />
            </a>
            <IconButton
              aria-label={`${t.remove} ${file.name}`}
              disabled={!!reason || loading || task.busy}
              onClick={() => {
                task.clear();
                setPending(file);
              }}
            >
              <Trash2 size={15} />
            </IconButton>
          </div>
        );
      })}
      {pending && (
        <Confirm
          title={p.deleteFile}
          danger
          icon={<Trash2 size={15} />}
          confirm={t.remove}
          onClose={() => setPending(undefined)}
          busy={task.busy}
          error={task.error}
          disabled={!!pendingBlock}
          onConfirm={() => remove(pending)}
        >
          <bdi>
            {pending.name} · {size(pending.size)}
          </bdi>
          <p>{p.deleteFileWarning}</p>
          {pendingBlock && (
            <p className="st-warning" role="status">
              {p[pendingBlock]}
            </p>
          )}
        </Confirm>
      )}
    </>
  );
}

export function ProjectAssets({ active, projectId }: { active: boolean; projectId: ProjectId }) {
  const p = useProjectLabels();
  const [open, setOpen] = useState(false);
  return (
    <details
      className="st-details"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{p.uploaded}</summary>
      {open && active && <AssetList projectId={projectId} />}
    </details>
  );
}
