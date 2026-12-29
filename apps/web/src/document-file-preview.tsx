import { opensInDefaultApp, type ProjectId, type WorkspaceFile } from "@eevee/protocol";
import {
  CodeXml,
  Copy,
  Eye,
  MessageSquarePlus,
  Pencil,
  RefreshCw,
  Search,
  WrapText,
} from "lucide-react";
import { memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { canCopyImages, copyImage } from "./copy-image.ts";
import { copyText } from "./copy-text.ts";
import { useDiskChange } from "./disk-change.ts";
import { DocumentBody } from "./document-body.tsx";
import { DocumentChangeSteps, type OpenChange } from "./document-change-steps.tsx";
import { DocumentConflictBanner } from "./document-conflict-banner.tsx";
import { useDocumentEditing } from "./document-editing.ts";
import { DocumentEncoding } from "./document-encoding.tsx";
import { useDocumentFile } from "./document-file.ts";
import { type FindSource, useDocumentFind } from "./document-find.tsx";
import { type FindLine, sourceLines } from "./document-find-core.ts";
import { useDocumentFocus } from "./document-focus.ts";
import { documentDrafts, type LeaveDocument } from "./document-leave.tsx";
import { DocumentNotice } from "./document-notice.tsx";
import { DocumentOutline } from "./document-outline.tsx";
import {
  type DocumentPreview,
  documentPreview,
  type GitStatus,
  type PreviewRevision,
  previewMode,
  previewNotice,
  showsFile,
  syncPreviewRevision,
  threadKind,
} from "./document-preview.ts";
import { type DocumentProblem, previewLimit, textKinds } from "./document-problem.ts";
import { documentQuote, type FileFocus, selectedSource } from "./document-quote.ts";
import { formatBytes } from "./document-text.ts";
import { DocumentThreads } from "./document-threads.tsx";
import { type DocumentTool, DocumentToolbar, type NativeActions } from "./document-toolbar.tsx";
import { useI18n } from "./i18n.tsx";
import type { ImageSize } from "./image-preview.tsx";
import { lazyPart } from "./lazy-part.ts";
import { openNatively } from "./open-natively.ts";
import { selectedLines } from "./pdf-text.ts";
import type { DiffSummary } from "./pierre-diff-view.tsx";
import { languageFor, previewKind, workspaceServeUrl, workspaceUrl } from "./preview.ts";
import type { Annotation, Quote } from "./quote.ts";
import { useScrollMemory } from "./scroll-memory.ts";
import { type SelectionChoice, SelectionQuote, SelectionTarget } from "./selection-quote.tsx";
import { shortcutHint } from "./shortcuts.ts";
import { useStoredFlag, wrapLines } from "./stored-flag.ts";
import { showError, showToast } from "./toast.ts";
import { ErrorLine, Loading } from "./ui.tsx";
import type { WordFacts } from "./word-view.tsx";
import type { WorkspaceChange } from "./workspace-changes.ts";
import { workspacePath } from "./workspace-path.ts";

const CodeEditor = lazyPart(() => import("./code-editor.tsx"));

const sourceTypes = new Set([
  "text/html",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "image/svg+xml",
]);
const OUTLINE_HEADINGS = 3;

function selectingIn(scope: HTMLElement | null) {
  if (!scope) return false;
  if (scope.querySelector(".pierre-quote-pill")) return true;
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && scope.contains(selection.anchorNode);
}

function headingCount(preview: DocumentPreview, word: WordFacts | undefined) {
  if (preview.kind === "word") return word?.headings ?? 0;
  if (preview.kind === "markdown") return preview.content.match(/^#{1,6}\s/gm)?.length ?? 0;
  return 0;
}

function awaitsMedia({ kind }: DocumentPreview) {
  return kind === "pdf" || kind === "frame" || kind === "image";
}

export const FilePreview = memo(function FilePreview({
  projectId,
  file,
  directory,
  location,
  binding,
  removed,
  id,
  gitStatus,
  onGitRefresh,
  leave,
  close,
  quote,
  focus,
  visit,
  back,
  active,
  pulse,
  changes,
  openChange,
  ask,
}: {
  projectId: ProjectId;
  file: WorkspaceFile;
  directory: string;
  location: string;
  binding: number;
  removed: boolean;
  id: string;
  visit?: number;
  gitStatus?: GitStatus;
  onGitRefresh?: () => void;
  leave: LeaveDocument;
  close: (id: string, name: string) => void;
  quote?: Quote;
  focus?: FileFocus;
  back?: () => void;
  active: boolean;
  pulse: number;
  changes: readonly WorkspaceChange[];
  openChange: OpenChange;
  ask: (item: Annotation) => void;
}) {
  const { t } = useI18n();
  const scope = useRef<HTMLElement>(null);
  const url = workspaceUrl(projectId, file.workspace, file.path);
  const wrap = useStoredFlag(wrapLines);
  const [revisionState, setRevisionState] = useState<PreviewRevision>(() => ({
    visit,
    revision: 0,
  }));
  const bumpRevision = useCallback(
    () => setRevisionState((current) => ({ ...current, revision: current.revision + 1 })),
    [],
  );
  const refresh = () => {
    bumpRevision();
    onGitRefresh?.();
  };
  const editing = useDocumentEditing({
    projectId,
    id,
    file,
    binding,
    removed,
    leave,
    saved: refresh,
  });
  const { draft, dirty, oversized, detached } = editing;
  const nextRevision = syncPreviewRevision(revisionState, visit, draft !== undefined);
  if (revisionState !== nextRevision) setRevisionState(nextRevision);
  const { revision } = nextRevision;

  const nativeKind = previewKind(file.mimeType);
  const [sourceMode, setSourceMode] = useState(draft !== undefined && nativeKind === "html");
  const hasSource = sourceTypes.has(file.mimeType);
  const requested = sourceMode && hasSource ? "text" : nativeKind;
  const [previousView, setView] = useState(() =>
    previewMode(undefined, focus, visit, gitStatus, dirty),
  );
  const view = previewMode(previousView, focus, visit, gitStatus, dirty);
  if (previousView !== view) setView(view);
  const { mode } = view;
  const fileShown = showsFile(mode);

  const { loaded, failed, chooseEncoding } = useDocumentFile(
    url,
    requested,
    revision,
    fileShown && !detached,
  );
  const [loadedMedia, setLoadedMedia] = useState(-1);
  const [failedMedia, setFailedMedia] = useState(-1);
  const preview = documentPreview({
    mode,
    requested,
    loaded,
    failed,
    drafted: draft !== undefined,
    mediaFailed: failedMedia === revision,
    framesPdf: navigator.pdfViewerEnabled !== false,
  });
  const problem = preview.kind === "problem" ? preview.problem : undefined;
  const content = loaded?.content;
  const mediaUrl =
    requested === "html"
      ? `${workspaceServeUrl(projectId, file.workspace, file.path)}?refresh=${revision}`
      : `${url}&refresh=${revision}`;

  const [diffSummary, setDiffSummary] = useState<DiffSummary>();
  const [imageSize, setImageSize] = useState<ImageSize>();
  const [pdfPages, setPdfPages] = useState<readonly FindLine[]>([]);
  const [wordFacts, setWordFacts] = useState<WordFacts>();

  const seenVisit = useRef(visit);
  const refreshGit = useRef(onGitRefresh);
  refreshGit.current = onGitRefresh;
  useEffect(() => {
    if (seenVisit.current === visit) return;
    seenVisit.current = visit;
    if (!documentDrafts.get(projectId, id)) refreshGit.current?.();
  }, [visit, projectId, id]);

  const pdfLines = useCallback(() => pdfPages, [pdfPages]);
  const lines = useMemo(
    () => (content === undefined ? undefined : () => sourceLines(content)),
    [content],
  );
  function findSourceOf({ kind }: DocumentPreview): FindSource {
    switch (kind) {
      case "diff":
        return diffSummary?.lines;
      case "paged":
        return "part";
      case "pdf":
        return pdfLines;
      case "word":
        return wordFacts && "rendered";
      case "markdown":
      case "table":
        return "rendered";
      case "code":
        return lines;
    }
  }
  const findSource = draft ? undefined : findSourceOf(preview);
  const find = useDocumentFind({ scope, active, source: findSource });

  const documentFocus = useDocumentFocus(view, draft ? draft.content : content);
  const [focusMissing, setFocusMissing] = useState(false);
  const notice = previewNotice({
    mode,
    preview,
    focus,
    gitStatus,
    dirty,
    mtimeMs: loaded?.mtimeMs,
    quoteChanged: documentFocus.changed || focusMissing,
  });

  const [stale, setStale] = useState(-1);
  const awaitingFile = fileShown && preview.kind === "loading";
  const refreshesQuietly =
    preview.kind === "diff" || requested === "image" || (fileShown && textKinds.has(requested));
  useDiskChange({
    url,
    known: draft ? draft.mtimeMs : loaded?.problem === "missing" ? "missing" : loaded?.mtimeMs,
    loading: !draft && awaitingFile,
    active: active && !detached,
    pulse: draft ? pulse + (visit ?? 0) : pulse,
    changed: () => {
      if (draft) editing.reportConflict();
      else if (refreshesQuietly && !selectingIn(scope.current)) refresh();
      else setStale(revision);
    },
  });

  function scrollReady({ kind }: DocumentPreview) {
    if (kind === "pdf") return loadedMedia >= 0;
    if (kind === "word") return wordFacts !== undefined;
    return kind === "diff" || content !== undefined;
  }
  useScrollMemory(
    scope,
    `${projectId}:${id}:${preview.kind === "diff" ? "diff" : sourceMode ? "source" : "file"}`,
    { ready: !draft && scrollReady(preview), restore: documentFocus.target === undefined },
  );

  const readable = preview.kind !== "problem" && preview.kind !== "paged";
  const togglesSource =
    !draft && fileShown && hasSource && (readable || requested === "image" || sourceMode);
  const tools: DocumentTool[] = [];
  if (!draft && preview.text && readable && !loaded?.encoding) {
    tools.push({
      label: "Edit file",
      icon: Pencil,
      inline: true,
      disabled: editing.busy || !Number.isFinite(loaded?.mtimeMs),
      run: () => {
        if (content !== undefined && loaded?.mtimeMs !== undefined)
          editing.start(content, loaded.mtimeMs);
      },
    });
  }
  if (togglesSource && !sourceMode)
    tools.push({ label: "Source", icon: CodeXml, run: () => setSourceMode(true) });
  const patch = preview.kind === "diff" ? diffSummary?.patch : undefined;
  if (patch)
    tools.push({ label: "Copy diff", icon: Copy, run: () => void copyText(patch(), "Copied") });
  else if ("content" in preview && !draft)
    tools.push({
      label: "Copy contents",
      icon: Copy,
      run: () => void copyText(preview.content, "Copied"),
    });
  else if (preview.kind === "image" && imageSize && canCopyImages())
    tools.push({
      label: "Copy image",
      icon: Copy,
      run: () =>
        void copyImage(mediaUrl).then(
          () => showToast("Copied"),
          () => showError("Copy failed"),
        ),
    });
  if (preview.kind === "diff") tools.push(...(diffSummary?.tools ?? []));
  const showsCode =
    preview.kind === "code" ||
    preview.kind === "paged" ||
    (preview.kind === "loading" && requested === "text");
  const wrapsCode = !draft && preview.text && showsCode;
  if (wrapsCode || patch)
    tools.push({
      label: "Wrap lines",
      icon: WrapText,
      pressed: wrap,
      run: () => wrapLines.set(!wrap),
    });
  if (!draft)
    tools.push({
      label: "Refresh file",
      icon: RefreshCw,
      busy: revision > 0 && (awaitingFile || (awaitsMedia(preview) && loadedMedia !== revision)),
      run: refresh,
    });
  const native: NativeActions = {
    ...(opensInDefaultApp(file.name) && {
      open: () => void openNatively(projectId, file.workspace, file.path, "open"),
    }),
    reveal: () => void openNatively(projectId, file.workspace, file.path, "reveal"),
  };
  const problemNotice = (shown: DocumentProblem) => (
    <DocumentNotice
      problem={shown}
      actions={{
        native,
        limit: previewLimit(requested),
        close: () => close(id, file.name),
        retry: refresh,
      }}
    />
  );

  const selectionScope = useRef<HTMLDivElement>(null);
  const selection = useRef<SelectionChoice | undefined>(undefined);
  function askDocument() {
    if (!active || !scope.current || scope.current.closest("[inert], [hidden]")) return;
    if (selection.current) selection.current("ask");
    else ask({ source: { kind: "file", workspace: file.workspace, path: file.path } });
  }
  const [threadTools, setThreadTools] = useState<HTMLDivElement | null>(null);
  const togglesDiff = !draft && gitStatus && gitStatus !== "pending" && gitStatus !== "D";
  const diffLabel = preview.kind === "diff" ? t("Exit diff mode") : t("View Git diff");
  const findLabel = t(findSource === "part" ? "Find in this part" : "Find in document");
  return (
    <section
      ref={scope}
      className="pane"
      aria-label={t("File preview")}
      data-document-find={findSource && active ? "" : undefined}
    >
      <DocumentToolbar
        name={file.name}
        location={location}
        fullPath={workspacePath(directory, file.path)}
        downloadUrl={url}
        native={detached || gitStatus === "D" || problem === "missing" ? undefined : native}
        tools={tools}
        back={back}
        status={
          preview.kind === "diff"
            ? diffSummary && (
                <span className="pierre-diff-stat">
                  <span data-added>+{diffSummary.additions}</span>{" "}
                  <span data-removed>−{diffSummary.deletions}</span>
                </span>
              )
            : preview.kind === "image" &&
              imageSize && (
                <span className="document-facts">
                  {imageSize.width} × {imageSize.height}
                  {loaded?.size !== undefined && ` · ${formatBytes(loaded.size)}`}
                </span>
              )
        }
      >
        {preview.kind === "diff" && (
          <DocumentChangeSteps
            file={file}
            changes={changes}
            open={(target) => openChange(target, id)}
          />
        )}
        {togglesDiff && (
          <button
            type="button"
            className="tab document-mode"
            aria-label={diffLabel}
            title={diffLabel}
            aria-pressed={preview.kind === "diff"}
            onClick={() => setView({ ...view, mode: preview.kind === "diff" ? "file" : "diff" })}
          >
            {t("Diff")}
          </button>
        )}
        {!draft && headingCount(preview, wordFacts) >= OUTLINE_HEADINGS && (
          <DocumentOutline scope={scope} />
        )}
        {togglesSource && sourceMode && (
          <button
            type="button"
            className="tab document-mode"
            aria-pressed="true"
            title={t("Preview")}
            onClick={() => setSourceMode(false)}
          >
            {t("Source")}
          </button>
        )}
        {findSource && (
          <button
            type="button"
            className="icon"
            aria-label={findLabel}
            title={shortcutHint(findLabel, "find")}
            onClick={find.start}
          >
            <Search />
          </button>
        )}
        {draft && (
          <button
            type="button"
            className="icon"
            aria-label={t("Exit edit mode")}
            title={t("Exit edit mode")}
            disabled={editing.busy}
            onClick={() => editing.discard(detached ? () => close(id, file.name) : undefined)}
          >
            <Eye />
          </button>
        )}
        {!draft && (
          <>
            <div ref={setThreadTools} className="contents" />
            <button
              type="button"
              className="icon"
              data-ask-document
              aria-label={t("Ask Router about this file")}
              title={shortcutHint(t("Ask Router about this file"), "composer")}
              onPointerDown={(event) => event.preventDefault()}
              onClick={askDocument}
            >
              <MessageSquarePlus />
              <span>{t("Ask Router")}</span>
            </button>
          </>
        )}
        {draft && (
          <button
            className="primary document-save"
            title={shortcutHint(t("Save"), "save")}
            type="button"
            disabled={!dirty || editing.busy || editing.conflict || oversized || detached}
            onClick={() => editing.save()}
          >
            {t("Save")}
          </button>
        )}
      </DocumentToolbar>
      {notice && (
        <div className="file-diff-banner" role="status">
          {t(notice)}
        </div>
      )}
      {detached ? (
        <div className="file-conflict" role="status">
          <span>
            {t(
              "The workspace moved or was removed. Saving is disabled. Copy your edits before closing this tab.",
            )}
          </span>
          {draft && (
            <button
              className="tab"
              type="button"
              onClick={() => void copyText(draft.content, "Copied")}
            >
              {t("Copy contents")}
            </button>
          )}
        </div>
      ) : (
        <DocumentConflictBanner
          projectId={projectId}
          file={file}
          url={url}
          editing={editing}
          reload={bumpRevision}
        />
      )}
      {find.bar}
      {!draft && stale === revision && (
        <div className="file-conflict" role="status">
          <span>{t("This file changed on disk.")}</span>
          <button className="tab" type="button" onClick={refresh}>
            {t("Show the latest")}
          </button>
        </div>
      )}
      {!draft && fileShown && loaded?.encoding && (
        <DocumentEncoding encoding={loaded.encoding} choose={chooseEncoding} />
      )}
      <ErrorLine
        message={editing.error || (oversized ? t("File is too large to save.") : undefined)}
      />
      <SelectionTarget value={selection}>
        <div ref={selectionScope} className="pane">
          {draft ? (
            <Suspense fallback={<Loading />}>
              <CodeEditor
                value={draft.content}
                onChange={editing.change}
                onSave={() => editing.save()}
                label={t("Edit file")}
                disabled={editing.busy}
                language={languageFor(file.name)}
                reveal={documentFocus.range}
              />
            </Suspense>
          ) : (
            <DocumentThreads
              projectId={projectId}
              path={file.path}
              workspace={file.workspace}
              visit={visit}
              active={active}
              kind={threadKind(preview)}
              content={preview.kind === "pdf" || preview.kind === "word" ? "" : content}
              focus={documentFocus.target}
              ask={ask}
              tools={threadTools}
              reportMissing={setFocusMissing}
            >
              <DocumentBody
                preview={preview}
                projectId={projectId}
                file={file}
                loaded={loaded}
                revision={revision}
                url={url}
                mediaUrl={mediaUrl}
                focus={documentFocus}
                find={find}
                quote={quote}
                wrap={wrap}
                notice={problemNotice}
                showFile={() => setView({ ...view, mode: "file" })}
                mediaLoaded={() => setLoadedMedia(revision)}
                mediaFailed={() => setFailedMedia(revision)}
                publishDiff={setDiffSummary}
                publishImage={setImageSize}
                publishPages={setPdfPages}
                publishWord={setWordFacts}
              />
            </DocumentThreads>
          )}
        </div>
        {active && quote && (
          <SelectionQuote
            key={draft ? "editor" : preview.kind}
            scope={selectionScope}
            quote={quote}
            format={(range, text) =>
              documentQuote(
                file,
                preview.kind,
                selectedSource(range, preview.kind === "pdf" ? selectedLines(range) : text),
              )
            }
          />
        )}
      </SelectionTarget>
    </section>
  );
});
