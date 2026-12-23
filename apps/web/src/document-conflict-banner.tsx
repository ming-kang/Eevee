import type { ProjectId, WorkspaceFile } from "@eevee/protocol";
import { DocumentConflict } from "./document-conflict.tsx";
import type { DocumentEditing } from "./document-editing.ts";
import { useI18n } from "./i18n.tsx";

export function DocumentConflictBanner({
  projectId,
  file,
  url,
  directory,
  editing,
  reload,
}: {
  projectId: ProjectId;
  file: WorkspaceFile;
  url: string;
  directory: string;
  editing: DocumentEditing;
  reload: () => void;
}) {
  const { t } = useI18n();
  const { draft, dirty, oversized, conflict, comparing, busy, save, setComparing, discard } =
    editing;
  if (!conflict) return null;
  return (
    <>
      <div className="file-conflict" role="alert">
        <span>{t("This file changed on disk.")}</span>
        <button className="tab" type="button" disabled={busy} onClick={() => discard(reload)}>
          {t("Reload from disk")}
        </button>
        <button
          className="tab"
          type="button"
          disabled={busy || !dirty || oversized}
          onClick={() => setComparing(true)}
        >
          {t("Compare…")}
        </button>
      </div>
      {comparing && draft && (
        <DocumentConflict
          projectId={projectId}
          workspace={file.workspace}
          path={file.path}
          url={url}
          directory={directory}
          mine={draft.content}
          busy={busy}
          reload={() => {
            setComparing(false);
            discard(reload);
          }}
          overwrite={save}
          close={() => setComparing(false)}
        />
      )}
    </>
  );
}
