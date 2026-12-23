import { mimeForFilename, type ProjectId } from "@eevee/protocol";
import type { SelectedLineRange } from "@pierre/diffs";
import { memo, type ReactNode, Suspense, useCallback } from "react";
import { api, useQuery } from "./api.ts";
import { PreviewBoundary } from "./document-boundary.tsx";
import type { FileFocus } from "./document-quote.ts";
import { useI18n } from "./i18n.tsx";
import { ImageDiff } from "./image-diff.tsx";
import { lazyPart } from "./lazy-part.ts";
import type { DiffSummary } from "./pierre-diff-view.tsx";
import { previewKind, workspaceUrl } from "./preview.ts";
import type { Quote } from "./quote.ts";
import { Empty, Loading } from "./ui.tsx";

const PierreDiffView = lazyPart(() =>
  import("./pierre-diff-view.tsx").then((m) => ({ default: m.PierreDiffView })),
);

export const DiffView = memo(function DiffView({
  projectId,
  workspace,
  relPath,
  revision,
  quoteRoot,
  quote,
  focus,
  found,
  wrap,
  publish,
  openCurrent,
  failed,
}: {
  projectId: ProjectId;
  workspace: number;
  relPath: string;
  revision: number;
  quoteRoot: string;
  quote?: Quote;
  focus?: FileFocus;
  found?: SelectedLineRange;
  wrap: boolean;
  publish: (summary: DiffSummary | undefined) => void;
  openCurrent: () => void;
  failed: ReactNode;
}) {
  const { t } = useI18n();
  const loadDiff = useCallback(
    (signal: AbortSignal) => api.getWorkspaceGitDiff(projectId, { workspace, relPath }, signal),
    [projectId, workspace, relPath],
  );
  const { data, error } = useQuery(loadDiff, revision);

  if (error) return failed;
  if (!data) return <Loading />;
  if (data.workspace !== workspace || data.relPath !== relPath) return failed;
  if (data.binary && previewKind(mimeForFilename(relPath)) === "image") {
    const current = workspaceUrl(projectId, { workspace, path: relPath });
    const committed = workspaceUrl(projectId, { workspace, path: data.prevRelPath ?? relPath });
    return (
      <ImageDiff
        key={revision}
        {...(data.status !== "U" &&
          data.status !== "A" && { before: `${committed}&revision=HEAD` })}
        {...(data.status !== "D" && { after: `${current}&refresh=${revision}` })}
      />
    );
  }
  if (data.binary) return <Empty>{t("Binary file changed.")}</Empty>;
  return (
    <PreviewBoundary resetOn={data} fallback={failed}>
      <Suspense fallback={<Loading />}>
        <PierreDiffView
          projectId={projectId}
          data={data}
          quoteRoot={quoteRoot}
          quote={quote}
          focus={focus}
          found={found}
          wrap={wrap}
          publish={publish}
          openCurrent={openCurrent}
        />
      </Suspense>
    </PreviewBoundary>
  );
});
