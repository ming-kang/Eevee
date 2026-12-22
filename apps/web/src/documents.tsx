import {
  type GitFileStatusCode,
  MAX_PREVIEW_BYTES,
  mimeForFilename,
  opensInDefaultApp,
  type ProjectId,
  type ProjectSummary,
  type WorkspaceFile,
} from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import type { SelectedLineRange } from "@pierre/diffs";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  Pencil,
  RefreshCw,
  Search,
  WrapText,
} from "lucide-react";
import {
  Component,
  Fragment,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api, useAction, useQuery, workspaceFetch } from "./api.ts";
import { canCopyImages, copyImage } from "./copy-image.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import { useDiskChange } from "./disk-change.ts";
import { DocumentConflict } from "./document-conflict.tsx";
import { type DocumentDraft, isDirty } from "./document-drafts.ts";
import { DocumentEncoding } from "./document-encoding.tsx";
import { type FindSource, useDocumentFind } from "./document-find.tsx";
import { type FindLine, sourceLines } from "./document-find-core.ts";
import { documentDrafts, type LeaveDocument } from "./document-leave.tsx";
import { DocumentNotice } from "./document-notice.tsx";
import { DocumentOutline } from "./document-outline.tsx";
import {
  type DocumentProblem,
  previewLimit,
  responseProblem,
  textKinds,
} from "./document-problem.ts";
import {
  type FileFocus,
  fileFocusMatchesFile,
  resolveFileFocus,
  selectedSource,
} from "./document-quote.ts";
import {
  type DocumentTab,
  documentTabId,
  type PreviewRevision,
  previewMode,
  syncPreviewRevision,
} from "./document-tabs.ts";
import { decodeText, formatBytes, looksBinary, type TextEncoding } from "./document-text.ts";
import { type AskAbout, DocumentThreads } from "./document-threads.tsx";
import { type DocumentTool, DocumentToolbar, type NativeActions } from "./document-toolbar.tsx";
import { ProblemError } from "./error-messages.ts";
import { useI18n } from "./i18n.tsx";
import { ImageDiff } from "./image-diff.tsx";
import { ImagePreview, type ImageSize } from "./image-preview.tsx";
import { LargeTextPreview } from "./large-text-preview.tsx";
import { lazyPart } from "./lazy-part.ts";
import { DocumentMarkdown } from "./markdown.tsx";
import { MediaPreview } from "./media-preview.tsx";
import { openNatively } from "./open-natively.ts";
import { PanelBoundary } from "./panel-boundary.tsx";
import { linkedPage, selectedLines } from "./pdf-text.ts";
import type { DiffSummary } from "./pierre-diff-view.tsx";
import {
  htmlPreviewAttributes,
  languageFor,
  previewKind,
  workspaceImageUrl,
  workspaceLink,
  workspaceServeUrl,
  workspaceUrl,
} from "./preview.ts";
import type { Annotation, Quote } from "./quote.ts";
import { useScrollMemory } from "./scroll-memory.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import { useStoredFlag, wrapLines } from "./stored-flag.ts";
import { TablePreview } from "./table-preview.tsx";
import { showError, showToast } from "./toast.tsx";
import { Empty, ErrorLine, Loading, useCopyFeedback } from "./ui.tsx";
import type { WordFacts } from "./word-view.tsx";
import type { WorkspaceChange } from "./workspace-changes.ts";
import type { WorkspaceGit } from "./workspace-git.ts";
import { workspacePath } from "./workspace-path.ts";

const CodeEditor = lazyPart(() => import("./code-editor.tsx"));
const Spreadsheet = lazyPart(() => import("./spreadsheet.tsx"));
const WordView = lazyPart(() => import("./word-view.tsx"));
const PdfView = lazyPart(() => import("./pdf-view.tsx").then((m) => ({ default: m.PdfView })));
const PierreDiffView = lazyPart(() =>
  import("./pierre-diff-view.tsx").then((m) => ({ default: m.PierreDiffView })),
);
const PierreCodeView = lazyPart(() =>
  import("./pierre-diff-view.tsx").then((m) => ({ default: m.PierreCodeView })),
);

const utf8Encoder = new TextEncoder();
const sourceTypes = new Set([
  "text/html",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "image/svg+xml",
]);
const OUTLINE_HEADINGS = 3;

const MAX_MOUNTED_FILE_TABS = 5;

type PreviewBoundaryProps = {
  resetOn: unknown;
  fallback: ReactNode;
  children: ReactNode;
};

class PreviewBoundary extends Component<PreviewBoundaryProps> {
  override state = { failed: false, source: this.props.resetOn };

  static getDerivedStateFromProps(props: PreviewBoundaryProps, state: PreviewBoundary["state"]) {
    return state.source === props.resetOn ? null : { failed: false, source: props.resetOn };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

const directoryName = (directory: string) =>
  directoryBreadcrumbs(directory).at(-1)?.name ?? directory;

const DiffView = memo(function DiffView({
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

export type OpenChange = (file: WorkspaceFile, from?: string) => void;

type LoadedFile = {
  problem?: DocumentProblem;
  content?: string;
  encoding?: TextEncoding;
  mtimeMs?: number;
  size?: number;
};

function selectingIn(scope: HTMLElement | null) {
  if (!scope) return false;
  if (scope.querySelector(".pierre-quote-pill")) return true;
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && scope.contains(selection.anchorNode);
}

const FilePreview = memo(function FilePreview({
  projectId,
  file,
  directory,
  id,
  gitStatus,
  onGitRefresh,
  leave,
  close,
  browse,
  quote,
  focus,
  visit,
  back,
  active,
  pulse,
  changes,
  openChange,
  addDraft,
}: {
  projectId: ProjectId;
  file: WorkspaceFile;
  directory: string;
  id: string;
  visit?: number;
  gitStatus?: GitFileStatusCode | "pending";
  onGitRefresh?: () => void;
  leave: LeaveDocument;
  close: (id: string, name: string) => void;
  browse: () => void;
  quote?: Quote;
  focus?: FileFocus;
  back?: () => void;
  active: boolean;
  pulse: number;
  changes: readonly WorkspaceChange[];
  openChange: OpenChange;
  addDraft: (item: Annotation) => boolean;
}) {
  const { t } = useI18n();
  const threads = useRef<AskAbout>(null);
  const [focusMissing, setFocusMissing] = useState(false);
  const askOrQuote = useCallback<Quote>(
    (text, source, point, intent) => {
      const here = source?.kind === "file" && source.path === file.path;
      if (intent === "ask" && here && threads.current) threads.current(source, text);
      else quote?.(text, source, point, intent);
    },
    [quote, file.path],
  );
  const scope = useRef<HTMLElement>(null);
  const url = workspaceUrl(projectId, file);
  const serveUrl = workspaceServeUrl(projectId, file);
  const resolveImage = useCallback(
    (href: string) =>
      workspaceImageUrl(projectId, { path: file.path, workspace: file.workspace }, href),
    [projectId, file.path, file.workspace],
  );
  const resolveLink = useCallback(
    (href: string) => workspaceLink({ path: file.path, workspace: file.workspace }, href),
    [file.path, file.workspace],
  );
  const fullPath = workspacePath(directory, file.path);
  const draft = useSyncExternalStore(documentDrafts.subscribe, () =>
    documentDrafts.get(projectId, id),
  );
  const setDraft = (next: DocumentDraft | undefined) => documentDrafts.set(projectId, id, next);
  const nativeKind = previewKind(file.mimeType);
  const [sourceMode, setSourceMode] = useState(draft !== undefined && nativeKind === "html");
  const hasSource = sourceTypes.has(file.mimeType);
  const requestedKind = sourceMode && hasSource ? "text" : nativeKind;
  const limit = previewLimit(requestedKind);
  const [encoding, setEncoding] = useState<TextEncoding>();
  const [imageSize, setImageSize] = useState<ImageSize>();
  const [stale, setStale] = useState(-1);
  const wrap = useStoredFlag(wrapLines);
  const [diffSummary, setDiffSummary] = useState<DiffSummary>();
  const dirty = isDirty(draft);
  const [previous, setMode] = useState(() =>
    previewMode(undefined, focus, visit, gitStatus, dirty),
  );
  const preview = previewMode(previous, focus, visit, gitStatus, dirty);
  if (previous !== preview) setMode(preview);
  const showDiff = preview.mode === "diff";
  const pendingDiff = preview.mode === "pending";
  const showFile = !showDiff && !pendingDiff;
  const visitFocus = useMemo(
    () => preview.focus && { ...preview.focus, visit: preview.visit },
    [preview],
  );
  const htmlPreview = showFile && requestedKind === "html";
  const readsText = showFile && textKinds.has(requestedKind);
  const media = showFile && (requestedKind === "pdf" || requestedKind === "image" || htmlPreview);
  const [revisionState, setRevisionState] = useState<PreviewRevision>(() => ({
    visit,
    revision: 0,
  }));
  const nextRevision = syncPreviewRevision(revisionState, visit, draft !== undefined);
  if (revisionState !== nextRevision) setRevisionState(nextRevision);
  const revision = nextRevision.revision;
  const bumpRevision = useCallback(
    () => setRevisionState((current) => ({ ...current, revision: current.revision + 1 })),
    [],
  );
  const [loadedMedia, setLoadedMedia] = useState(-1);
  const [failedMedia, setFailedMedia] = useState(-1);
  const [wordFacts, setWordFacts] = useState<WordFacts>();
  const [pdfPages, setPdfPages] = useState<readonly FindLine[]>([]);
  const [conflict, setConflict] = useState(false);
  const [comparing, setComparing] = useState(false);
  const seenVisit = useRef(visit);
  const refreshGit = useRef(onGitRefresh);
  refreshGit.current = onGitRefresh;
  useEffect(() => {
    if (seenVisit.current === visit) return;
    seenVisit.current = visit;
    if (!documentDrafts.get(projectId, id)) refreshGit.current?.();
  }, [visit, projectId, id]);
  useEffect(
    () => () => {
      if (!isDirty(documentDrafts.get(projectId, id))) documentDrafts.set(projectId, id, undefined);
    },
    [projectId, id],
  );
  const write = useAction();
  const oversizedDraft =
    draft !== undefined &&
    dirty &&
    draft.content.length * 3 > MAX_PREVIEW_BYTES &&
    utf8Encoder.encode(draft.content).length > MAX_PREVIEW_BYTES;
  const mediaUrl = htmlPreview ? `${serveUrl}?refresh=${revision}` : `${url}&refresh=${revision}`;
  const loadBytes = useCallback(
    async (signal: AbortSignal) => {
      const response = await workspaceFetch(url, { signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.arrayBuffer();
    },
    [url],
  );
  const load = useCallback(
    async (signal: AbortSignal): Promise<LoadedFile> => {
      const response = await workspaceFetch(url, { signal, cache: "no-cache" });
      const problem = responseProblem(response, limit);
      const mtime = response.headers.get("X-File-Mtime");
      const facts = {
        ...(response.ok && { size: Number(response.headers.get("Content-Length")) }),
        ...(mtime !== null && { mtimeMs: Number(mtime) }),
      };
      if (problem || !readsText) {
        await response.body?.cancel();
        return problem ? { ...facts, problem } : facts;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      const unknown = requestedKind === "unknown";
      const decoded = unknown && looksBinary(bytes) ? undefined : decodeText(bytes, encoding);
      if (!decoded) return { ...facts, problem: unknown ? "unsupported" : "encoding" };
      return {
        ...facts,
        content: decoded.text,
        ...(decoded.encoding && { encoding: decoded.encoding }),
      };
    },
    [readsText, requestedKind, encoding, limit, url],
  );
  const result = useQuery(load, revision, showFile);
  const content = result.data?.content;
  const kind =
    requestedKind === "unknown" && (draft || content !== undefined) ? "text" : requestedKind;
  const textKind = readsText && kind !== "unknown";
  const readOnly = result.data?.encoding !== undefined;
  const problem: DocumentProblem | undefined = result.error
    ? "unreadable"
    : (result.data?.problem ??
      ((kind === "audio" || kind === "video") && failedMedia === revision
        ? "media"
        : kind === "image" && failedMedia === revision
          ? "image"
          : kind === "pdf" && failedMedia === revision && navigator.pdfViewerEnabled === false
            ? "pdf"
            : kind === "download" && result.data
              ? "unsupported"
              : undefined));
  const paged = problem === "too-large" && readsText;
  const readsPdf =
    showFile && kind === "pdf" && !problem && !!result.data && failedMedia !== revision;
  const readsWord = showFile && kind === "word" && !problem && !!result.data;
  const pdfLines = useCallback(() => pdfPages, [pdfPages]);
  const lines = useMemo(
    () => (content === undefined ? undefined : () => sourceLines(content)),
    [content],
  );
  const findSource: FindSource = draft
    ? undefined
    : showDiff
      ? diffSummary?.lines
      : paged
        ? "part"
        : readsPdf
          ? pdfLines
          : readsWord && wordFacts
            ? "rendered"
            : problem || content === undefined
              ? undefined
              : kind === "markdown" || kind === "table"
                ? "rendered"
                : lines;
  const find = useDocumentFind({ scope, active, source: findSource });
  const focusContent = draft ? draft.content : content;
  const focusResolution = useMemo(() => {
    if (
      !visitFocus ||
      visitFocus.revision === "HEAD" ||
      preview.mode !== "file" ||
      focusContent === undefined
    )
      return;
    return resolveFileFocus(focusContent, visitFocus);
  }, [visitFocus, focusContent, preview.mode]);
  const start = focusResolution?.kind === "match" ? focusResolution.start : undefined;
  const end = focusResolution?.kind === "match" ? focusResolution.end : undefined;
  const focusRange = useMemo(
    () => (start && end ? { start, end, visit: preview.visit } : undefined),
    [start, end, preview],
  );
  const heading = preview.mode === "file" ? visitFocus?.heading : undefined;
  const jump = useMemo(
    () => (heading === undefined ? undefined : { heading, visit: visitFocus }),
    [heading, visitFocus],
  );
  const pdfFocus = useMemo(() => {
    const page = visitFocus?.page ?? linkedPage(visitFocus?.heading);
    if (!page) return;
    return { page, excerpt: visitFocus?.excerpt, context: visitFocus?.context };
  }, [visitFocus]);
  const focusHasTarget =
    focus !== undefined &&
    (focus.start !== undefined || focus.end !== undefined || (focus.excerpt?.trim() ?? "") !== "");
  const deliveryNotice =
    focus?.deliveredAt === undefined
      ? undefined
      : dirty || (result.data?.mtimeMs !== undefined && result.data.mtimeMs > focus.deliveredAt)
        ? t("File modified after delivery. Showing the current version.")
        : !textKind || result.data?.mtimeMs === undefined
          ? t("Current workspace file, not a snapshot.")
          : undefined;
  const diffNotice =
    preview.mode === "dirty"
      ? t("Diff not opened. Your unsaved edits are still in the editor.")
      : preview.mode === "unavailable"
        ? t("Diff content is unavailable.")
        : showDiff && gitStatus === "D"
          ? t("This file was deleted. Showing what was removed.")
          : showDiff && focus?.deliveredAt !== undefined
            ? t("Current difference from the last commit, not a snapshot of that run.")
            : undefined;
  const focusNotice =
    diffNotice ??
    deliveryNotice ??
    (focus === undefined || pendingDiff
      ? undefined
      : focus.revision === "HEAD"
        ? dirty || !gitStatus
          ? t("The quoted version is no longer different from the last commit.")
          : undefined
        : showDiff
          ? undefined
          : focusResolution?.kind === "changed" || focusMissing
            ? t("The quoted text has changed. Showing the current file.")
            : focusHasTarget &&
                problem !== "missing" &&
                !readsPdf &&
                !readsWord &&
                (paged || !textKind)
              ? t("This preview can’t point to the quoted place.")
              : undefined);
  const refreshing =
    revision > 0 &&
    !problem &&
    (result.data === undefined ? showFile : media && loadedMedia !== revision);
  const refresh = () => {
    bumpRevision();
    onGitRefresh?.();
  };
  useDiskChange({
    url,
    known: draft
      ? draft.mtimeMs
      : result.data?.problem === "missing"
        ? "missing"
        : result.data?.mtimeMs,
    loading: !draft && showFile && result.data === undefined && !result.error,
    active,
    pulse: draft ? pulse + (visit ?? 0) : pulse,
    changed: () => {
      if (draft) setConflict(true);
      else if ((showDiff || readsText || kind === "image") && !selectingIn(scope.current))
        refresh();
      else setStale(revision);
    },
  });
  useScrollMemory(
    scope,
    `${projectId}:${id}:${showDiff ? "diff" : sourceMode ? "source" : "file"}`,
    {
      ready:
        !draft &&
        (showDiff ||
          content !== undefined ||
          (readsPdf && loadedMedia >= 0) ||
          (readsWord && wordFacts !== undefined)),
      restore: visitFocus === undefined,
    },
  );
  const leaveEditor = (then?: () => void) =>
    leave({
      id,
      name: file.name,
      proceed: () => {
        setDraft(undefined);
        setConflict(false);
        then?.();
      },
    });
  function save(overwriting?: number) {
    if (!draft || !dirty || oversizedDraft || write.busy) return;
    if (conflict && overwriting === undefined) return;
    const { content, mtimeMs } = draft;
    void write.run(async () => {
      try {
        const next = await api.writeWorkspaceFile(projectId, file, content, {
          expectedMtime: overwriting ?? mtimeMs,
        });
        documentDrafts.saved(projectId, id, content, next.mtimeMs);
        setConflict(false);
        setComparing(false);
        bumpRevision();
        onGitRefresh?.();
        showToast("File saved");
      } catch (error) {
        if (isApiError(error, "file_conflict")) setConflict(true);
        else if (isApiError(error, "file_not_found")) {
          setConflict(false);
          setComparing(false);
          throw new ProblemError({
            text: "This file is no longer here. Copy your edits before closing it.",
          });
        } else throw error;
      }
    });
  }
  const { copy } = useCopyFeedback("Copied");
  const showsCode = textKind && !draft && ((!problem && kind === "text") || paged);
  const tools: DocumentTool[] = [
    {
      label: "Refresh file",
      icon: RefreshCw,
      busy: refreshing,
      disabled: draft !== undefined,
      run: refresh,
    },
  ];
  if (findSource) tools.push({ label: "Find in document", icon: Search, run: find.start });
  const patch = showDiff ? diffSummary?.patch : undefined;
  if (patch) tools.push({ label: "Copy diff", icon: Copy, run: () => void copy(patch()) });
  else if (textKind && !draft && !problem && content !== undefined)
    tools.push({ label: "Copy contents", icon: Copy, run: () => void copy(content) });
  else if (showFile && kind === "image" && imageSize && !problem && canCopyImages())
    tools.push({
      label: "Copy image",
      icon: Copy,
      run: () =>
        void copyImage(mediaUrl).then(
          () => showToast("Copied"),
          () => showError("Copy failed"),
        ),
    });
  if (showDiff) tools.push(...(diffSummary?.tools ?? []));
  if (showsCode || patch)
    tools.push({
      label: "Wrap lines",
      icon: WrapText,
      pressed: wrap,
      run: () => wrapLines.set(!wrap),
    });
  const native: NativeActions = {
    ...(opensInDefaultApp(file.name) && {
      open: () => void openNatively(projectId, file, "open"),
    }),
    reveal: () => void openNatively(projectId, file, "reveal"),
  };
  const notice = (shown: DocumentProblem) => (
    <DocumentNotice
      problem={shown}
      actions={{
        name: file.name,
        downloadUrl: url,
        native,
        limit,
        browse,
        close: () => close(id, file.name),
        retry: refresh,
      }}
    />
  );
  const changeIndex = showDiff
    ? changes.findIndex(
        (change) => change.file.workspace === file.workspace && change.file.path === file.path,
      )
    : -1;
  const parent = file.path.split("/").slice(0, -1);
  const headings = readsWord
    ? (wordFacts?.headings ?? 0)
    : kind === "markdown"
      ? (content?.match(/^#{1,6}\s/gm)?.length ?? 0)
      : 0;
  const outlined = showFile && !draft && !problem && headings >= OUTLINE_HEADINGS;
  return (
    <section
      ref={scope}
      className="pane"
      aria-label={t("File preview")}
      data-document-find={findSource && active ? "" : undefined}
    >
      <DocumentToolbar
        name={file.name}
        location={[directoryName(directory), ...parent].join("/")}
        fullPath={fullPath}
        downloadUrl={url}
        native={gitStatus === "D" || problem === "missing" ? undefined : native}
        tools={tools}
        back={back}
        status={
          showDiff
            ? diffSummary && (
                <span className="pierre-diff-stat">
                  <span data-added>+{diffSummary.additions}</span>{" "}
                  <span data-removed>−{diffSummary.deletions}</span>
                </span>
              )
            : kind === "image" &&
              !problem &&
              imageSize && (
                <span className="document-facts">
                  {imageSize.width} × {imageSize.height}
                  {result.data?.size !== undefined && ` · ${formatBytes(result.data.size)}`}
                </span>
              )
        }
      >
        {changeIndex >= 0 && changes.length > 1 && (
          <div className="change-steps">
            {(
              [
                ["Previous changed file", ChevronLeft, changes[changeIndex - 1]],
                ["Next changed file", ChevronRight, changes[changeIndex + 1]],
              ] as const
            ).map(([label, Icon, target], index) => (
              <Fragment key={label}>
                {index > 0 && (
                  <span>
                    {changeIndex + 1} / {changes.length}
                  </span>
                )}
                <button
                  type="button"
                  className="icon"
                  aria-label={t(label)}
                  title={target ? `${t(label)} · ${target.file.name}` : t(label)}
                  disabled={!target}
                  onClick={() => target && openChange(target.file, id)}
                >
                  <Icon />
                </button>
              </Fragment>
            ))}
          </div>
        )}
        {!draft && gitStatus && gitStatus !== "pending" && gitStatus !== "D" && (
          <button
            type="button"
            className="tab document-mode"
            aria-label={showDiff ? t("Exit diff mode") : t("View Git diff")}
            title={showDiff ? t("Exit diff mode") : t("View Git diff")}
            aria-pressed={showDiff}
            onClick={() => setMode({ ...preview, mode: showDiff ? "file" : "diff" })}
          >
            {t("Diff")}
          </button>
        )}
        {outlined && <DocumentOutline scope={scope} />}
        {!draft && showFile && hasSource && !(problem && kind !== "image") && (
          <button
            type="button"
            className="tab document-mode"
            aria-pressed={sourceMode}
            onClick={() => setSourceMode(!sourceMode)}
          >
            {t("Source")}
          </button>
        )}
        {textKind && (draft || (!problem && !readOnly)) && (
          <button
            type="button"
            className="icon"
            aria-label={draft ? t("Exit edit mode") : t("Edit file")}
            title={draft ? t("Exit edit mode") : t("Edit file")}
            aria-pressed={draft !== undefined}
            disabled={write.busy || (!draft && !Number.isFinite(result.data?.mtimeMs))}
            onClick={() => {
              if (draft) leaveEditor();
              else if (content !== undefined && result.data?.mtimeMs !== undefined)
                setDraft({ saved: content, content, mtimeMs: result.data.mtimeMs });
            }}
          >
            {draft ? <Eye /> : <Pencil />}
          </button>
        )}
        {draft && (
          <button
            className="primary document-save"
            type="button"
            disabled={!dirty || write.busy || conflict || oversizedDraft}
            onClick={() => save()}
          >
            {t("Save")}
          </button>
        )}
      </DocumentToolbar>
      {focusNotice && (
        <div className="file-diff-banner" role="status">
          {focusNotice}
        </div>
      )}
      {conflict && (
        <div className="file-conflict" role="alert">
          <span>{t("File changed on disk. Reload or overwrite with your edits.")}</span>
          <button
            className="tab"
            type="button"
            disabled={write.busy}
            onClick={() => leaveEditor(bumpRevision)}
          >
            {t("Reload from disk")}
          </button>
          <button
            className="tab"
            type="button"
            disabled={write.busy || !dirty || oversizedDraft}
            onClick={() => setComparing(true)}
          >
            {t("Compare…")}
          </button>
        </div>
      )}
      {conflict && comparing && draft && (
        <DocumentConflict
          projectId={projectId}
          workspace={file.workspace}
          path={file.path}
          url={url}
          directory={directory}
          mine={draft.content}
          busy={write.busy}
          reload={() => {
            setComparing(false);
            leaveEditor(bumpRevision);
          }}
          overwrite={save}
          close={() => setComparing(false)}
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
      {!draft && showFile && result.data?.encoding && (
        <DocumentEncoding encoding={result.data.encoding} choose={setEncoding} />
      )}
      <ErrorLine
        message={write.error || (oversizedDraft ? t("File is too large to save.") : undefined)}
      />
      {draft ? (
        <Suspense fallback={<Loading />}>
          <CodeEditor
            value={draft.content}
            onChange={(content) => {
              const current = documentDrafts.get(projectId, id);
              if (current) setDraft({ ...current, content });
            }}
            onSave={() => save()}
            label={t("Edit file")}
            disabled={write.busy}
            language={languageFor(file.name)}
            reveal={focusRange}
          />
        </Suspense>
      ) : (
        <DocumentThreads
          projectId={projectId}
          path={file.path}
          workspace={directory}
          visit={visit}
          active={active}
          kind={
            readsPdf
              ? "pages"
              : readsWord
                ? "prose"
                : !showFile || content === undefined || problem
                  ? "whole"
                  : kind === "markdown" || kind === "table"
                    ? "prose"
                    : "code"
          }
          content={readsPdf || readsWord ? "" : content}
          focus={visitFocus}
          draft={addDraft}
          reportMissing={setFocusMissing}
          handle={threads}
        >
          {showDiff ? (
            <DiffView
              projectId={projectId}
              workspace={file.workspace}
              relPath={file.path}
              revision={revision}
              quoteRoot={directory}
              quote={quote && askOrQuote}
              focus={visitFocus}
              found={find.target}
              wrap={wrap}
              publish={setDiffSummary}
              openCurrent={() => setMode({ ...preview, mode: "file" })}
              failed={notice("diff")}
            />
          ) : paged ? (
            <LargeTextPreview
              url={url}
              size={result.data?.size ?? file.size}
              revision={revision}
              wrap={wrap}
              failed={notice("unreadable")}
              unreadable={notice(requestedKind === "unknown" ? "unsupported" : "encoding")}
            />
          ) : problem ? (
            notice(problem)
          ) : pendingDiff || result.data === undefined ? (
            <Loading />
          ) : readsPdf ? (
            <PreviewBoundary resetOn={revision} fallback={notice("code")}>
              <Suspense fallback={<Loading />}>
                <PdfView
                  url={mediaUrl}
                  focus={pdfFocus}
                  searching={find.open}
                  found={find.target}
                  publish={setPdfPages}
                  ready={() => setLoadedMedia(revision)}
                  failed={() => setFailedMedia(revision)}
                />
              </Suspense>
            </PreviewBoundary>
          ) : kind === "pdf" || htmlPreview ? (
            <iframe
              key={mediaUrl}
              className="pdf-preview"
              title={file.name}
              src={mediaUrl}
              {...(htmlPreview ? htmlPreviewAttributes : {})}
              onLoad={() => setLoadedMedia(revision)}
            />
          ) : kind === "image" ? (
            <ImagePreview
              key={mediaUrl}
              url={mediaUrl}
              name={file.name}
              onLoad={(size) => {
                setLoadedMedia(revision);
                setImageSize(size);
              }}
              onError={() => setFailedMedia(revision)}
            />
          ) : kind === "audio" || kind === "video" ? (
            <MediaPreview
              key={mediaUrl}
              kind={kind}
              url={mediaUrl}
              name={file.name}
              failed={() => setFailedMedia(revision)}
            />
          ) : kind === "spreadsheet" ? (
            <Suspense fallback={<Loading />}>
              <Spreadsheet key={revision} load={loadBytes} failed={notice("workbook")} />
            </Suspense>
          ) : readsWord ? (
            <PreviewBoundary resetOn={revision} fallback={notice("word")}>
              <Suspense fallback={<Loading />}>
                <WordView
                  load={loadBytes}
                  revision={revision}
                  focus={visitFocus}
                  shown={setWordFacts}
                  failed={notice("word")}
                />
              </Suspense>
            </PreviewBoundary>
          ) : content === undefined ? null : kind === "markdown" ? (
            <div className="scroll document-prose">
              <DocumentMarkdown
                focus={focusRange}
                jump={jump}
                source={content}
                resolveImage={resolveImage}
                resolveLink={resolveLink}
              />
            </div>
          ) : kind === "table" ? (
            <TablePreview
              focus={focusRange}
              searching={find.open}
              source={content}
              delimiter={file.mimeType === "text/csv" ? "," : "\t"}
            />
          ) : (
            <PreviewBoundary resetOn={result.data} fallback={notice("code")}>
              <Suspense fallback={<Loading />}>
                <PierreCodeView
                  projectId={projectId}
                  workspace={file.workspace}
                  relPath={file.path}
                  name={file.name}
                  content={content}
                  quoteRoot={directory}
                  quote={quote && askOrQuote}
                  focusRange={focusRange}
                  found={find.target}
                  wrap={wrap}
                />
              </Suspense>
            </PreviewBoundary>
          )}
        </DocumentThreads>
      )}
      {quote && (
        <SelectionQuote
          scope={scope}
          quote={showFile && !draft ? askOrQuote : quote}
          format={(range, text) => {
            const picked = selectedSource(range, readsPdf ? selectedLines(range) : text);
            const { text: source, start, end, context } = picked;
            return {
              text: source,
              source: {
                kind: "file",
                workspace: directory,
                path: file.path,
                ...(start !== undefined &&
                  !readsWord &&
                  (readsPdf ? { page: start } : { start, end })),
                ...(context && { context }),
              },
            };
          }}
        />
      )}
    </section>
  );
});

export const Documents = memo(function Documents({
  project,
  tabs,
  active,
  dirty,
  git,
  hidden,
  inert,
  pulse,
  changes,
  openChange,
  leave,
  close,
  browse,
  back,
  quote,
  addDraft,
  fileFocus,
  children,
}: {
  project: ProjectSummary;
  tabs: readonly DocumentTab[];
  active?: string;
  dirty: ReadonlySet<string>;
  git: WorkspaceGit;
  hidden: boolean;
  inert: boolean;
  pulse: number;
  changes: readonly WorkspaceChange[];
  openChange: OpenChange;
  leave: LeaveDocument;
  close: (id: string, name: string) => void;
  browse: () => void;
  back: () => void;
  quote?: Quote;
  addDraft: (item: Annotation) => boolean;
  fileFocus?: FileFocus;
  children?: ReactNode;
}) {
  const shownPane = useRef<HTMLDivElement>(null);
  const shown = useRef(active);
  useEffect(() => {
    if (shown.current === active) return;
    shown.current = active;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        shownPane.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
  const [recent, setRecent] = useState<readonly string[]>([]);
  if (active && recent[0] !== active)
    setRecent([active, ...recent.filter((id) => id !== active)].slice(0, MAX_MOUNTED_FILE_TABS));
  return (
    <div className="documents pane" hidden={hidden} inert={inert}>
      {children}
      {tabs.map((tab) => {
        const id = documentTabId(tab);
        const selected = id === active;
        const workspace = project.workspaces.indexOf(tab.workspaceId);
        if (workspace < 0 || !(selected || dirty.has(id) || recent.includes(id))) return null;
        return (
          <div
            key={id}
            ref={selected ? shownPane : undefined}
            className="pane"
            tabIndex={-1}
            hidden={!selected}
          >
            <PanelBoundary resetKeys={[project.id, active]}>
              <DocumentPane
                projectId={project.id}
                tab={tab}
                workspace={workspace}
                git={git}
                leave={leave}
                close={close}
                browse={browse}
                back={back}
                quote={quote}
                addDraft={addDraft}
                active={selected && !hidden}
                pulse={pulse}
                changes={changes}
                openChange={openChange}
                fileFocus={fileFocus}
              />
            </PanelBoundary>
          </div>
        );
      })}
    </div>
  );
});

function DocumentPane({
  tab,
  workspace,
  git,
  fileFocus,
  back,
  ...rest
}: {
  projectId: ProjectId;
  tab: DocumentTab;
  workspace: number;
  git: WorkspaceGit;
  leave: LeaveDocument;
  close: (id: string, name: string) => void;
  browse: () => void;
  back: () => void;
  quote?: Quote;
  addDraft: (item: Annotation) => boolean;
  active: boolean;
  pulse: number;
  changes: readonly WorkspaceChange[];
  openChange: OpenChange;
  fileFocus?: FileFocus;
}) {
  const file = useMemo(() => ({ ...tab.file, workspace }), [tab.file, workspace]);
  const info = git.byWorkspace.get(workspace);
  const focus = fileFocus && fileFocusMatchesFile(fileFocus, file) ? fileFocus : undefined;
  return (
    <FilePreview
      {...rest}
      directory={tab.workspaceId}
      file={file}
      id={documentTabId(tab)}
      gitStatus={
        git.pending ? "pending" : info?.isGitRepo ? info.statusByPath.get(tab.file.path) : undefined
      }
      onGitRefresh={info?.isGitRepo ? git.refresh : undefined}
      visit={tab.visit}
      focus={focus}
      back={focus && back}
    />
  );
}
