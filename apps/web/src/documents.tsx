import {
  type GitFileStatusCode,
  MAX_PREVIEW_BYTES,
  type ProjectId,
  type ProjectSummary,
  type WorkspaceFile,
} from "@eevee/protocol";
import { isApiError } from "@eevee/protocol/client";
import { Copy, Eye, File, Folder, Pencil, RefreshCw, WrapText, X } from "lucide-react";
import {
  Component,
  type Dispatch,
  memo,
  type ReactNode,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api, isRetiredProject, useAction, useQuery, workspaceFetch } from "./api.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import {
  createDocumentDrafts,
  type DocumentDraft,
  isDirty,
  type LeaveRequest,
  requestLeave,
  settleLeave,
} from "./document-drafts.ts";
import { DocumentNotice } from "./document-notice.tsx";
import { type DocumentProblem, previewLimit, responseProblem } from "./document-problem.ts";
import {
  type FileFocus,
  fileFocusMatchesFile,
  resolveFileFocus,
  selectedSource,
} from "./document-quote.ts";
import {
  closeDocumentTab,
  type DocumentTabs,
  documentTabId,
  type PreviewRevision,
  previewMode,
  syncPreviewRevision,
} from "./document-tabs.ts";
import { type DocumentPlacement, type DocumentTool, DocumentToolbar } from "./document-toolbar.tsx";
import { ProblemError } from "./error-messages.ts";
import { type ExplorerTarget, FileExplorer } from "./file-explorer.tsx";
import type { WorkspaceGitInfo } from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { ImagePreview } from "./image-preview.tsx";
import { lazyPart } from "./lazy-part.ts";
import { DocumentMarkdown } from "./markdown.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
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
import type { Quote } from "./quote.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import { TablePreview } from "./table-preview.tsx";
import { showToast } from "./toast.tsx";
import { ConfirmDialog, Empty, ErrorLine, useCopyFeedback } from "./ui.tsx";

const CodeEditor = lazyPart(() => import("./code-editor.tsx"));
const Spreadsheet = lazyPart(() => import("./spreadsheet.tsx"));
const PierreDiffView = lazyPart(() =>
  import("./pierre-diff-view.tsx").then((m) => ({ default: m.PierreDiffView })),
);
const PierreCodeView = lazyPart(() =>
  import("./pierre-diff-view.tsx").then((m) => ({ default: m.PierreCodeView })),
);

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

const drafts = createDocumentDrafts();

function useUnsavedWarning() {
  const unsaved = useSyncExternalStore(drafts.subscribe, () =>
    drafts.dirtyProjects().some((id) => !isRetiredProject(id)),
  );
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
}

const windowsDirectory = /^(?:[a-z]:|\\\\)/i;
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
  wrap,
  publish,
  failed,
}: {
  projectId: ProjectId;
  workspace: number;
  relPath: string;
  revision: number;
  quoteRoot: string;
  quote?: Quote;
  focus?: FileFocus;
  wrap: boolean;
  publish: (summary: DiffSummary | undefined) => void;
  failed: ReactNode;
}) {
  const { t } = useI18n();
  const loadDiff = useCallback(
    (signal: AbortSignal) => api.getWorkspaceGitDiff(projectId, { workspace, relPath }, signal),
    [projectId, workspace, relPath],
  );
  const { data, error } = useQuery(loadDiff, revision);

  if (error) return failed;
  if (!data) return <Empty>{t("Loading…")}</Empty>;
  if (data.workspace !== workspace || data.relPath !== relPath) return failed;
  if (data.binary) return <Empty>{t("Binary file changed.")}</Empty>;
  return (
    <PreviewBoundary resetOn={data} fallback={failed}>
      <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
        <PierreDiffView
          projectId={projectId}
          data={data}
          quoteRoot={quoteRoot}
          quote={quote}
          focus={focus}
          wrap={wrap}
          publish={publish}
        />
      </Suspense>
    </PreviewBoundary>
  );
});

type LoadedFile = { problem?: DocumentProblem; content?: string; mtimeMs?: number };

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
  expanded,
  toggleExpanded,
}: {
  projectId: ProjectId;
  file: WorkspaceFile;
  directory: string;
  id: string;
  visit?: number;
  gitStatus?: GitFileStatusCode | "pending";
  onGitRefresh?: () => void;
  leave: (request: LeaveRequest) => void;
  close: (id: string, name: string) => void;
  browse: () => void;
  quote?: Quote;
  focus?: FileFocus;
} & DocumentPlacement) {
  const { t } = useI18n();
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
  const separator = windowsDirectory.test(directory) ? "\\" : "/";
  const fullPath = `${directory.endsWith(separator) ? directory : directory + separator}${file.path.replaceAll("/", separator)}`;
  const kind = previewKind(file.mimeType);
  const limit = previewLimit(kind);
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(projectId, id));
  const setDraft = (next: DocumentDraft | undefined) => drafts.set(projectId, id, next);
  const [sourceMode, setSourceMode] = useState(draft !== undefined);
  const [wrap, setWrap] = useState(false);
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
  const htmlPreview = showFile && kind === "html" && !sourceMode;
  const textKind =
    showFile &&
    (kind === "markdown" || kind === "table" || kind === "text" || (kind === "html" && sourceMode));
  const media = showFile && (kind === "pdf" || kind === "image" || htmlPreview);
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
  const [conflict, setConflict] = useState(false);
  const seenVisit = useRef(draft ? null : visit);
  const refreshGit = useRef(onGitRefresh);
  refreshGit.current = onGitRefresh;
  useEffect(() => {
    if (seenVisit.current === visit) return;
    seenVisit.current = visit;
    const current = drafts.get(projectId, id);
    if (!current) {
      refreshGit.current?.();
      return;
    }
    const controller = new AbortController();
    workspaceFetch(url, { signal: controller.signal, cache: "no-cache" }).then(
      async (response) => {
        await response.body?.cancel();
        const mtime = response.headers.get("X-File-Mtime");
        if (response.ok && mtime !== null && Number(mtime) !== current.mtimeMs) setConflict(true);
      },
      () => {},
    );
    return () => controller.abort();
  }, [visit, url, projectId, id]);
  useEffect(
    () => () => {
      if (!isDirty(drafts.get(projectId, id))) drafts.set(projectId, id, undefined);
    },
    [projectId, id],
  );
  const write = useAction();
  const oversizedDraft =
    draft !== undefined &&
    dirty &&
    draft.content.length * 3 > MAX_PREVIEW_BYTES &&
    utf8Encoder.encode(draft.content).length > MAX_PREVIEW_BYTES;
  const tooLarge = textKind && !revision && file.size > limit;
  const mediaUrl = htmlPreview ? `${serveUrl}?refresh=${revision}` : `${url}&refresh=${revision}`;
  const loadSpreadsheet = useCallback(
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
      if (problem || !textKind) await response.body?.cancel();
      if (problem) return { problem };
      const mtime = response.headers.get("X-File-Mtime");
      const mtimeMs = mtime === null ? undefined : Number(mtime);
      if (!textKind) return { mtimeMs };
      const bytes = await response.arrayBuffer();
      try {
        return { content: utf8Decoder.decode(bytes), mtimeMs };
      } catch {
        return { problem: "encoding" };
      }
    },
    [textKind, limit, url],
  );
  const result = useQuery(load, revision, showFile && !tooLarge);
  const content = result.data?.content;
  const problem = tooLarge
    ? "too-large"
    : result.error
      ? "unreadable"
      : (result.data?.problem ??
        (kind === "image" && failedMedia === revision
          ? "image"
          : kind === "download" && result.data
            ? "unsupported"
            : undefined));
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
          : undefined;
  const focusNotice =
    diffNotice ??
    deliveryNotice ??
    (focus === undefined || pendingDiff
      ? undefined
      : focus.revision === "HEAD"
        ? dirty || !gitStatus
          ? t("Quoted source is unavailable")
          : undefined
        : showDiff
          ? undefined
          : focusResolution?.kind === "changed"
            ? t("Quoted source is unavailable")
            : focusHasTarget && (tooLarge || !textKind)
              ? t("Quoted source is unavailable")
              : undefined);
  const refreshing =
    revision > 0 &&
    !problem &&
    (result.data === undefined ? showFile : media && loadedMedia !== revision);
  const refresh = () => {
    bumpRevision();
    onGitRefresh?.();
  };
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
  function save(overwrite = false) {
    if (!draft || !dirty || oversizedDraft || write.busy || (conflict && !overwrite)) return;
    const { content, mtimeMs } = draft;
    void write.run(async () => {
      try {
        const next = await api.writeWorkspaceFile(
          projectId,
          file,
          content,
          overwrite ? {} : { expectedMtime: mtimeMs },
        );
        drafts.saved(projectId, id, content, next.mtimeMs);
        setConflict(false);
        bumpRevision();
        onGitRefresh?.();
        showToast("File saved");
      } catch (error) {
        if (isApiError(error, "file_conflict")) setConflict(true);
        else if (isApiError(error, "file_not_found")) {
          setConflict(false);
          throw new ProblemError({
            text: "This file is no longer here. Copy your edits before closing it.",
          });
        } else throw error;
      }
    });
  }
  const { copy } = useCopyFeedback("Copied");
  const showsCode = textKind && !draft && !problem && (kind === "text" || kind === "html");
  const tools: DocumentTool[] = [
    {
      label: "Refresh file",
      icon: RefreshCw,
      busy: refreshing,
      disabled: draft !== undefined,
      run: refresh,
    },
  ];
  const patch = showDiff ? diffSummary?.patch : undefined;
  if (patch) tools.push({ label: "Copy diff", icon: Copy, run: () => void copy(patch()) });
  else if (textKind && !draft && !problem && content !== undefined)
    tools.push({ label: "Copy contents", icon: Copy, run: () => void copy(content) });
  if (showDiff) tools.push(...(diffSummary?.tools ?? []));
  if (showsCode || patch)
    tools.push({
      label: "Wrap lines",
      icon: WrapText,
      pressed: wrap,
      run: () => setWrap((current) => !current),
    });
  const notice = (shown: DocumentProblem) => (
    <DocumentNotice
      problem={shown}
      actions={{
        name: file.name,
        downloadUrl: url,
        limit,
        browse,
        close: () => close(id, file.name),
        retry: refresh,
      }}
    />
  );
  const parent = file.path.split("/").slice(0, -1);
  return (
    <section ref={scope} className="pane" aria-label={t("File preview")}>
      <DocumentToolbar
        name={file.name}
        location={[directoryName(directory), ...parent].join("/")}
        fullPath={fullPath}
        downloadUrl={url}
        tools={tools}
        placement={{ expanded, toggleExpanded }}
        status={
          showDiff &&
          diffSummary && (
            <span className="pierre-diff-stat">
              <span data-added>+{diffSummary.additions}</span>{" "}
              <span data-removed>−{diffSummary.deletions}</span>
            </span>
          )
        }
      >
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
        {!draft && showFile && kind === "html" && (
          <button
            type="button"
            className="tab document-mode"
            aria-pressed={sourceMode}
            onClick={() => setSourceMode(!sourceMode)}
          >
            {t("Source")}
          </button>
        )}
        {textKind && (draft || !problem) && (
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
            onClick={() => save(true)}
          >
            {t("Overwrite")}
          </button>
        </div>
      )}
      <ErrorLine
        message={write.error || (oversizedDraft ? t("File is too large to save.") : undefined)}
      />
      {draft ? (
        <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
          <CodeEditor
            value={draft.content}
            onChange={(content) => {
              const current = drafts.get(projectId, id);
              if (current) setDraft({ ...current, content });
            }}
            onSave={() => save()}
            label={t("Edit file")}
            disabled={write.busy}
            language={languageFor(file.name)}
            reveal={focusRange}
          />
        </Suspense>
      ) : showDiff ? (
        <DiffView
          projectId={projectId}
          workspace={file.workspace}
          relPath={file.path}
          revision={revision}
          quoteRoot={directory}
          quote={quote}
          focus={visitFocus}
          wrap={wrap}
          publish={setDiffSummary}
          failed={notice("diff")}
        />
      ) : problem ? (
        notice(problem)
      ) : pendingDiff || result.data === undefined ? (
        <Empty>{t("Loading…")}</Empty>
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
          onLoad={() => setLoadedMedia(revision)}
          onError={() => setFailedMedia(revision)}
        />
      ) : kind === "spreadsheet" ? (
        <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
          <Spreadsheet key={revision} load={loadSpreadsheet} failed={notice("workbook")} />
        </Suspense>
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
          source={content}
          delimiter={file.mimeType === "text/csv" ? "," : "\t"}
        />
      ) : (
        <PreviewBoundary resetOn={result.data} fallback={notice("code")}>
          <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
            <PierreCodeView
              projectId={projectId}
              workspace={file.workspace}
              relPath={file.path}
              name={file.name}
              content={content}
              quoteRoot={directory}
              quote={quote}
              focusRange={focusRange}
              wrap={wrap}
            />
          </Suspense>
        </PreviewBoundary>
      )}
      {quote && (
        <SelectionQuote
          scope={scope}
          quote={quote}
          format={(range, text) => {
            const { text: source, start, end } = selectedSource(range, text);
            return {
              text: source,
              source: {
                kind: "file",
                workspace: directory,
                path: file.path,
                ...(start === undefined ? {} : { start, end }),
              },
            };
          }}
        />
      )}
    </section>
  );
});

export function Documents({
  project,
  documents,
  setDocuments,
  active = true,
  quote,
  fileFocus,
  folder,
  clearFileFocus,
  openDocument,
  expanded,
  toggleExpanded,
}: {
  project: ProjectSummary;
  documents: DocumentTabs;
  setDocuments: Dispatch<SetStateAction<DocumentTabs>>;
  active?: boolean;
  quote?: Quote;
  fileFocus?: FileFocus;
  folder?: ExplorerTarget;
  clearFileFocus?: () => void;
  openDocument: (file: WorkspaceFile) => boolean;
} & DocumentPlacement) {
  const { t } = useI18n();
  const dirtyTabs = useSyncExternalStore(drafts.subscribe, () => drafts.dirty(project.id));
  useUnsavedWarning();
  const shownPane = useRef<HTMLDivElement>(null);
  const shown = useRef(documents.active);
  useEffect(() => {
    if (shown.current === documents.active) return;
    shown.current = documents.active;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body)
        shownPane.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [documents.active]);
  const [recentFileTabs, setRecentFileTabs] = useState<string[]>([]);
  const [gitRevision, setGitRevision] = useState(0);
  const refreshGit = useCallback(() => setGitRevision((current) => current + 1), []);
  const loadGitStatus = useCallback(
    (signal: AbortSignal) => api.getProjectGitStatus(project.id, signal),
    [project.id],
  );
  const gitQuery = useQuery(loadGitStatus, project.updatedAt + gitRevision, active);
  const gitByWorkspace = useMemo(() => {
    const map = new Map<number, WorkspaceGitInfo>();
    for (const ws of gitQuery.data?.workspaces ?? []) {
      const statusByPath = new Map<string, GitFileStatusCode>();
      for (const entry of ws.entries) {
        statusByPath.set(entry.relPath, entry.status);
      }
      map.set(ws.workspace, {
        isGitRepo: ws.isGitRepo,
        statusByPath,
        entries: ws.entries,
      });
    }
    return map;
  }, [gitQuery.data]);

  const tabFileMap = useMemo(() => {
    const map = new Map<string, WorkspaceFile>();
    for (const tab of documents.tabs) {
      const workspace = project.workspaces.indexOf(tab.workspaceId);
      if (workspace >= 0) {
        map.set(documentTabId(tab), { ...tab.file, workspace });
      }
    }
    return map;
  }, [documents.tabs, project.workspaces]);

  useEffect(() => {
    setRecentFileTabs((current) => {
      const valid = current.filter((id) => tabFileMap.has(id));
      const activeId = documents.active;
      if (activeId && tabFileMap.has(activeId)) {
        const next = [activeId, ...valid.filter((id) => id !== activeId)].slice(
          0,
          MAX_MOUNTED_FILE_TABS,
        );
        if (next.length === current.length && next.every((id, i) => id === current[i])) {
          return current;
        }
        return next;
      }
      return valid.length === current.length ? current : valid;
    });
  }, [documents.active, tabFileMap]);

  const mountedFileSet = useMemo(() => new Set(recentFileTabs), [recentFileTabs]);

  const activeExplorerFile = useMemo(() => {
    const targetId =
      documents.active && tabFileMap.has(documents.active) ? documents.active : recentFileTabs[0];
    const file = targetId ? tabFileMap.get(targetId) : undefined;
    return file ? { workspace: file.workspace, path: file.path } : undefined;
  }, [documents.active, tabFileMap, recentFileTabs]);

  const openTabs = useMemo(() => new Set(documents.tabs.map(documentTabId)), [documents.tabs]);
  const knownTabs = useRef(openTabs);
  useEffect(() => {
    for (const id of knownTabs.current)
      if (!openTabs.has(id)) drafts.set(project.id, id, undefined);
    knownTabs.current = openTabs;
  }, [openTabs, project.id]);

  const [pendingLeave, setPendingLeave] = useState<LeaveRequest>();
  const activeLeave = useRef<LeaveRequest>(undefined);
  const trackLeave = useCallback((next: LeaveRequest | undefined) => {
    activeLeave.current = next;
    setPendingLeave(next);
  }, []);
  const leave = useCallback(
    (request: LeaveRequest) => {
      const decision = requestLeave(activeLeave.current, request.id, drafts.dirty(project.id));
      if (decision === "confirm") trackLeave(request);
      else if (decision === "proceed") request.proceed();
    },
    [project.id, trackLeave],
  );
  useEffect(() => {
    if (!pendingLeave) return;
    const decision = settleLeave(pendingLeave, openTabs, dirtyTabs);
    if (decision === "wait") return;
    trackLeave(undefined);
    if (decision === "proceed") pendingLeave.proceed();
  }, [pendingLeave, openTabs, dirtyTabs, trackLeave]);
  const close = useCallback(
    (id: string, name: string) =>
      leave({ id, name, proceed: () => setDocuments((current) => closeDocumentTab(current, id)) }),
    [leave, setDocuments],
  );
  const browse = useCallback(
    () => setDocuments((current) => ({ ...current, active: null })),
    [setDocuments],
  );
  const revealTab = useCallback((tab: HTMLDivElement | null) => {
    tab?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, []);
  const openExplorerFile = useCallback(
    (file: WorkspaceFile) => {
      if (openDocument(file)) clearFileFocus?.();
    },
    [clearFileFocus, openDocument],
  );
  return (
    <>
      <nav
        className="document-tabs"
        aria-label={t("Open documents")}
        hidden={!documents.tabs.length}
      >
        <button
          type="button"
          className="document-files"
          aria-pressed={documents.active === null}
          onClick={browse}
        >
          <Folder /> {t("Files")}
        </button>
        <div className="document-tab-strip">
          {documents.tabs.map((tab) => {
            const id = documentTabId(tab);
            const title = tab.file.name;
            const selected = documents.active === id;
            const dirty = dirtyTabs.has(id);
            return (
              <div
                className="document-tab"
                key={id}
                data-active={selected}
                ref={selected ? revealTab : undefined}
              >
                <button
                  type="button"
                  aria-pressed={selected}
                  title={tab.file.label}
                  onClick={() => setDocuments((current) => ({ ...current, active: id }))}
                  onMouseDown={(event) => {
                    if (event.button === 1) event.preventDefault();
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      close(id, title);
                    }
                  }}
                >
                  <File />
                  <span className="truncate">{title}</span>
                  {dirty && (
                    <span
                      className="document-dirty"
                      title={t("Unsaved changes")}
                      aria-label={t("Unsaved changes")}
                      role="img"
                    />
                  )}
                </button>
                <button
                  type="button"
                  className="document-tab-close"
                  aria-label={t("Close {name}", { name: title })}
                  title={t("Close {name}", { name: title })}
                  onClick={() => close(id, title)}
                >
                  <X />
                </button>
              </div>
            );
          })}
        </div>
      </nav>
      <PanelBoundary resetKeys={[project.id, documents.active]} hidden={documents.active !== null}>
        <FileExplorer
          project={project}
          hidden={documents.active !== null}
          active={active && documents.active === null}
          activeFile={activeExplorerFile}
          folder={folder}
          gitByWorkspace={gitByWorkspace}
          onRefreshGit={refreshGit}
          open={openExplorerFile}
          introduce={!documents.tabs.length}
          expanded={expanded}
          toggleExpanded={toggleExpanded}
        />
      </PanelBoundary>
      {documents.tabs.map((tab) => {
        const id = documentTabId(tab);
        const selected = id === documents.active;
        const file = tabFileMap.get(id);
        if (!file) return null;
        const wsGit = gitByWorkspace.get(file.workspace);
        const gitStatus = wsGit?.isGitRepo ? wsGit.statusByPath.get(tab.file.path) : undefined;
        return selected || dirtyTabs.has(id) || mountedFileSet.has(id) ? (
          <div
            key={id}
            ref={selected ? shownPane : undefined}
            className="pane"
            tabIndex={-1}
            hidden={!selected}
          >
            <PanelBoundary resetKeys={[project.id, documents.active]}>
              <FilePreview
                projectId={project.id}
                directory={tab.workspaceId}
                file={file}
                id={id}
                gitStatus={!gitQuery.data && !gitQuery.error ? "pending" : gitStatus}
                onGitRefresh={wsGit?.isGitRepo ? refreshGit : undefined}
                leave={leave}
                close={close}
                browse={browse}
                expanded={expanded}
                toggleExpanded={toggleExpanded}
                quote={quote}
                visit={tab.visit}
                focus={fileFocus && fileFocusMatchesFile(fileFocus, file) ? fileFocus : undefined}
              />
            </PanelBoundary>
          </div>
        ) : null;
      })}
      {pendingLeave && (
        <ConfirmDialog
          title={t("Discard unsaved changes?")}
          message={t("Edits to {name} since the last save will be lost. This can’t be undone.", {
            name: pendingLeave.name,
          })}
          confirm={t("Discard changes")}
          onClose={() => trackLeave(undefined)}
          onConfirm={() => {
            trackLeave(undefined);
            pendingLeave.proceed();
          }}
        />
      )}
    </>
  );
}
