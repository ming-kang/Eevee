import type { ProjectId, WorkspaceFile } from "@eevee/protocol";
import { type ReactNode, Suspense, useCallback } from "react";
import { PreviewBoundary } from "./document-boundary.tsx";
import { DiffView } from "./document-diff.tsx";
import type { LoadedFile } from "./document-file.ts";
import type { useDocumentFind } from "./document-find.tsx";
import type { FindLine } from "./document-find-core.ts";
import type { DocumentFocus } from "./document-focus.ts";
import type { DocumentPreview } from "./document-preview.ts";
import type { DocumentProblem } from "./document-problem.ts";
import { ImagePreview, type ImageSize } from "./image-preview.tsx";
import { LargeTextPreview } from "./large-text-preview.tsx";
import { lazyPart } from "./lazy-part.ts";
import { DocumentMarkdown } from "./markdown.tsx";
import { MediaPreview } from "./media-preview.tsx";
import type { DiffSummary } from "./pierre-diff-view.tsx";
import { htmlPreviewAttributes, workspaceImageUrl, workspaceLink } from "./preview.ts";
import type { Quote } from "./quote.ts";
import { TablePreview } from "./table-preview.tsx";
import { Loading } from "./ui.tsx";
import type { WordFacts } from "./word-view.tsx";

const Spreadsheet = lazyPart(() => import("./spreadsheet.tsx"));
const WordView = lazyPart(() => import("./word-view.tsx"));
const PdfView = lazyPart(() => import("./pdf-view.tsx").then((m) => ({ default: m.PdfView })));
const PierreCodeView = lazyPart(() =>
  import("./pierre-diff-view.tsx").then((m) => ({ default: m.PierreCodeView })),
);

export function DocumentBody({
  preview,
  projectId,
  file,
  directory,
  loaded,
  revision,
  url,
  mediaUrl,
  focus,
  find,
  quote,
  wrap,
  notice,
  showFile,
  mediaLoaded,
  mediaFailed,
  publishDiff,
  publishImage,
  publishPages,
  publishWord,
}: {
  preview: DocumentPreview;
  projectId: ProjectId;
  file: WorkspaceFile;
  directory: string;
  loaded?: LoadedFile;
  revision: number;
  url: string;
  mediaUrl: string;
  focus: DocumentFocus;
  find: Pick<ReturnType<typeof useDocumentFind>, "open" | "target">;
  quote?: Quote;
  wrap: boolean;
  notice: (problem: DocumentProblem) => ReactNode;
  showFile: () => void;
  mediaLoaded: () => void;
  mediaFailed: () => void;
  publishDiff: (summary: DiffSummary | undefined) => void;
  publishImage: (size: ImageSize) => void;
  publishPages: (pages: readonly FindLine[]) => void;
  publishWord: (facts: WordFacts) => void;
}) {
  const { path, workspace } = file;
  const resolveImage = useCallback(
    (href: string) => workspaceImageUrl(projectId, { path, workspace }, href),
    [projectId, path, workspace],
  );
  const resolveLink = useCallback(
    (href: string) => workspaceLink({ path, workspace }, href),
    [path, workspace],
  );
  switch (preview.kind) {
    case "diff":
      return (
        <DiffView
          projectId={projectId}
          workspace={workspace}
          relPath={path}
          revision={revision}
          quoteRoot={directory}
          quote={quote}
          focus={focus.target}
          found={find.target}
          wrap={wrap}
          publish={publishDiff}
          openCurrent={showFile}
          failed={notice("diff")}
        />
      );
    case "loading":
      return <Loading />;
    case "problem":
      return notice(preview.problem);
    case "paged":
      return (
        <LargeTextPreview
          url={url}
          size={loaded?.size ?? file.size}
          revision={revision}
          wrap={wrap}
          failed={notice("unreadable")}
          unreadable={notice(preview.text ? "encoding" : "unsupported")}
        />
      );
    case "pdf":
      return (
        <PreviewBoundary resetOn={revision} fallback={notice("code")}>
          <Suspense fallback={<Loading />}>
            <PdfView
              url={mediaUrl}
              focus={focus.page}
              searching={find.open}
              found={find.target}
              publish={publishPages}
              ready={mediaLoaded}
              failed={mediaFailed}
            />
          </Suspense>
        </PreviewBoundary>
      );
    case "frame":
      return (
        <iframe
          key={mediaUrl}
          className="pdf-preview"
          title={file.name}
          src={mediaUrl}
          {...(preview.sandboxed ? htmlPreviewAttributes : {})}
          onLoad={mediaLoaded}
        />
      );
    case "image":
      return (
        <ImagePreview
          key={mediaUrl}
          url={mediaUrl}
          name={file.name}
          onLoad={(size) => {
            mediaLoaded();
            publishImage(size);
          }}
          onError={mediaFailed}
        />
      );
    case "audio":
    case "video":
      return (
        <MediaPreview
          key={mediaUrl}
          kind={preview.kind}
          url={mediaUrl}
          name={file.name}
          failed={mediaFailed}
        />
      );
    case "spreadsheet":
      return (
        <Suspense fallback={<Loading />}>
          <Spreadsheet bytes={preview.bytes} failed={notice("workbook")} />
        </Suspense>
      );
    case "word":
      return (
        <PreviewBoundary resetOn={preview.bytes} fallback={notice("word")}>
          <Suspense fallback={<Loading />}>
            <WordView
              bytes={preview.bytes}
              focus={focus.target}
              shown={publishWord}
              failed={notice("word")}
            />
          </Suspense>
        </PreviewBoundary>
      );
    case "markdown":
      return (
        <div className="scroll document-prose">
          <DocumentMarkdown
            focus={focus.range}
            jump={focus.jump}
            source={preview.content}
            resolveImage={resolveImage}
            resolveLink={resolveLink}
          />
        </div>
      );
    case "table":
      return (
        <TablePreview
          focus={focus.range}
          searching={find.open}
          source={preview.content}
          delimiter={file.mimeType === "text/csv" ? "," : "\t"}
        />
      );
    case "code":
      return (
        <PreviewBoundary resetOn={loaded} fallback={notice("code")}>
          <Suspense fallback={<Loading />}>
            <PierreCodeView
              projectId={projectId}
              workspace={workspace}
              relPath={path}
              name={file.name}
              content={preview.content}
              quoteRoot={directory}
              quote={quote}
              focusRange={focus.range}
              found={find.target}
              wrap={wrap}
            />
          </Suspense>
        </PreviewBoundary>
      );
  }
}
