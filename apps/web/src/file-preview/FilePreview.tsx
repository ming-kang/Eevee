import { API_PREFIX, type ProjectId, type WorkspaceKey } from "@eevee/protocol";
import { Download } from "lucide-react";
import { lazy, type ReactNode, Suspense, useState } from "react";
import { errorDetail } from "../lib/errors.ts";
import { downloadFile, rawPath } from "../surfaces/files/file-actions.tsx";
import { useLabels } from "../surfaces/files/labels.ts";
import { basename } from "../surfaces/files/tree-model.ts";
import { Button, EmptyState, Spinner } from "../ui/index.ts";
import { Boundary } from "../workbench/Boundary.tsx";
import { byteLimit, richFormat } from "./formats.ts";
import { usePreviewLabels } from "./labels.ts";
import { PreviewLimit } from "./limits.ts";
import { Selection } from "./Selection.tsx";
import "./preview.css";

const DocumentView = lazy(() => import("./DocumentView.tsx"));
const ImageView = lazy(() => import("./ImageView.tsx"));
const MediaView = lazy(() => import("./MediaView.tsx"));
const PdfView = lazy(() => import("./PdfView.tsx"));

type Props = {
  projectId: ProjectId;
  workspace: WorkspaceKey;
  path: string;
  mimeType: string;
  size: number;
  active: boolean;
};

export type Fallback = (error?: unknown) => ReactNode;

export function FilePreview({ projectId, workspace, path, mimeType, size, active }: Props) {
  const [attempt, retry] = useState(0);
  const t = useLabels();
  const preview = usePreviewLabels();
  if (!active) return null;
  const kind = richFormat(path, mimeType);
  const file = { workspace, path };
  const url = rawPath(projectId, file);
  const src = API_PREFIX + url;
  const name = basename(path);
  const limit = kind ? byteLimit(kind) : 0;
  const title = kind ? preview.failed[kind] : t.unsupported;
  const fallback: Fallback = (error) => {
    const problem = error instanceof PreviewLimit ? error.reason : undefined;
    return (
      <div className="rich-error panel-scroll" role="alert">
        <EmptyState
          title={
            problem === "bytes"
              ? preview.large(limit / 1024 ** 2)
              : problem === "complex"
                ? preview.complex
                : title
          }
          description={!problem && error ? errorDetail(error) : undefined}
          action={
            <div>
              {kind && !problem && <Button onClick={() => retry(attempt + 1)}>{t.refresh}</Button>}
              <Button variant="outline" onClick={() => downloadFile(projectId, file)}>
                <Download size={15} />
                {t.download}
              </Button>
            </div>
          }
        />
      </div>
    );
  };
  if (!kind) return fallback();
  if (size > limit) return fallback(new PreviewLimit("bytes"));
  return (
    <Boundary key={`${url}:${kind}:${attempt}`} title={title}>
      <Suspense
        fallback={
          <div className="fp-loading">
            <Spinner />
          </div>
        }
      >
        {kind === "image" ? (
          <ImageView src={src} name={name} fallback={fallback} />
        ) : kind === "audio" || kind === "video" ? (
          <MediaView kind={kind} src={src} name={name} fallback={fallback} />
        ) : (
          <Selection projectId={projectId} file={file}>
            {kind === "pdf" ? (
              <PdfView src={src} fallback={fallback} />
            ) : (
              <DocumentView kind={kind} url={url} name={name} fallback={fallback} />
            )}
          </Selection>
        )}
      </Suspense>
    </Boundary>
  );
}
