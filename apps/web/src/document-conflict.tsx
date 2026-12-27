import type { ProjectId, WorkspaceGitDiffResponse, WorkspaceKey } from "@eevee/protocol";
import { Suspense, useCallback, useMemo, useState } from "react";
import { useQuery, workspaceFetch } from "./api.ts";
import { decodeText } from "./document-text.ts";
import { useI18n } from "./i18n.tsx";
import { lazyPart } from "./lazy-part.ts";
import type { DiffSummary } from "./pierre-diff-view.tsx";
import { Dialog, ErrorLine, Loading } from "./ui.tsx";

const PierreDiffView = lazyPart(() =>
  import("./pierre-diff-view.tsx").then((m) => ({ default: m.PierreDiffView })),
);

export function DocumentConflict({
  projectId,
  workspace,
  path,
  url,
  directory,
  mine,
  busy,
  reload,
  overwrite,
  close,
}: {
  projectId: ProjectId;
  workspace: WorkspaceKey;
  path: string;
  url: string;
  directory: string;
  mine: string;
  busy: boolean;
  reload: () => void;
  overwrite: (mtimeMs: number) => void;
  close: () => void;
}) {
  const { t } = useI18n();
  const [summary, setSummary] = useState<DiffSummary>();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const response = await workspaceFetch(url, { signal, cache: "no-store" });
      const mtime = response.headers.get("X-File-Mtime");
      if (!response.ok || mtime === null) throw new Error(`HTTP ${response.status}`);
      const text = decodeText(new Uint8Array(await response.arrayBuffer()))?.text;
      if (text === undefined) throw new Error("Unreadable text");
      return { text, mtimeMs: Number(mtime) };
    },
    [url],
  );
  const { data: disk, error } = useQuery(load);
  const data = useMemo<WorkspaceGitDiffResponse | undefined>(
    () =>
      disk && {
        workspace,
        relPath: path,
        status: "M",
        diff: "",
        oldContent: disk.text,
        newContent: mine,
        binary: false,
        truncated: false,
      },
    [disk, workspace, path, mine],
  );
  const same = disk?.text === mine;
  return (
    <Dialog title={t("Compare your edits")} onClose={close} className="document-conflict">
      {same ? (
        <p>{t("Your edits match the file on disk.")}</p>
      ) : (
        <>
          {summary && (
            <p className="pierre-diff-stat">
              <span data-removed>
                {t("On disk")} −{summary.deletions}
              </span>
              <span data-added>
                {t("Your edits")} +{summary.additions}
              </span>
            </p>
          )}
          <div className="document-conflict-diff">
            {error ? (
              <ErrorLine message={t("Couldn’t read this file")} />
            ) : data ? (
              <Suspense fallback={<Loading />}>
                <PierreDiffView
                  projectId={projectId}
                  data={data}
                  quoteRoot={directory}
                  wrap
                  publish={setSummary}
                />
              </Suspense>
            ) : (
              <Loading />
            )}
          </div>
        </>
      )}
      <div className="dialog-actions">
        <button type="button" className="button" data-autofocus onClick={close}>
          {t("Keep editing")}
        </button>
        <button type="button" className="button" disabled={busy} onClick={reload}>
          {t("Reload from disk")}
        </button>
        <button
          type="button"
          className="button danger"
          disabled={busy || !disk}
          onClick={() => disk && overwrite(disk.mtimeMs)}
        >
          {t("Overwrite")}
        </button>
      </div>
    </Dialog>
  );
}
