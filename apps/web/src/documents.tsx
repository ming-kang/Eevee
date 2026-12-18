import {
  type GitFileStatusCode,
  MAX_PREVIEW_BYTES,
  type ProjectId,
  type ProjectSummary,
  type WorkspaceFile,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Eye,
  File,
  Folder,
  Pencil,
  RefreshCw,
  X,
} from "lucide-react";
import {
  Component,
  type Dispatch,
  lazy,
  memo,
  type ReactNode,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery, workspaceFetch } from "./api.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import {
  type FileFocus,
  fileFocusMatchesFile,
  resolveFileFocus,
  selectedSource,
} from "./document-quote.ts";
import {
  closeDocumentTab,
  type DocumentTab,
  type DocumentTabs,
  documentTabId,
  openDocumentTab,
  type PreviewRevision,
  previewMode,
  syncPreviewRevision,
} from "./document-tabs.ts";
import { FileExplorer } from "./file-explorer.tsx";
import type { WorkspaceGitInfo } from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { ImagePreview } from "./image-preview.tsx";
import { DocumentMarkdown } from "./markdown.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import {
  htmlPreviewAttributes,
  languageFor,
  previewKind,
  workspaceImageUrl,
  workspaceServeUrl,
  workspaceUrl,
} from "./preview.ts";
import type { Quote } from "./quote.ts";
import { SelectionQuote } from "./selection-quote.tsx";
import { TablePreview } from "./table-preview.tsx";
import { showToast } from "./toast.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const CodeEditor = lazy(() => import("./code-editor.tsx"));
const Spreadsheet = lazy(() => import("./spreadsheet.tsx"));
const PierreDiffView = lazy(() =>
  import("./pierre-diff-view.tsx").then((m) => ({ default: m.PierreDiffView })),
);
const PierreCodeView = lazy(() =>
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

function useDirtyWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
}

const MAX_SPREADSHEET_BYTES = 16 * MAX_PREVIEW_BYTES;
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
}: {
  projectId: ProjectId;
  workspace: number;
  relPath: string;
  revision: number;
  quoteRoot: string;
  quote?: Quote;
  focus?: FileFocus;
}) {
  const { t } = useI18n();
  const loadDiff = useCallback(
    (signal: AbortSignal) => api.getWorkspaceGitDiff(projectId, { workspace, relPath }, signal),
    [projectId, workspace, relPath],
  );
  const diffResult = useQuery(loadDiff, revision);

  if (diffResult.error) return <ErrorLine message={diffResult.error} />;
  if (!diffResult.data) return <Empty>{t("Loading…")}</Empty>;
  if (diffResult.data.workspace !== workspace || diffResult.data.relPath !== relPath) {
    return <Empty>{t("Diff content is unavailable.")}</Empty>;
  }
  if (diffResult.data.binary) return <Empty>{t("Binary file changed.")}</Empty>;
  return (
    <PreviewBoundary
      resetOn={diffResult.data}
      fallback={<Empty>{t("Diff content is unavailable.")}</Empty>}
    >
      <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
        <PierreDiffView
          projectId={projectId}
          data={diffResult.data}
          quoteRoot={quoteRoot}
          quote={quote}
          focus={focus}
        />
      </Suspense>
    </PreviewBoundary>
  );
});

const FilePreview = memo(function FilePreview({
  projectId,
  file,
  directory,
  id,
  gitStatus,
  onGitRefresh,
  onDirty,
  quote,
  focus,
  visit,
}: {
  projectId: ProjectId;
  file: WorkspaceFile;
  directory: string;
  id: string;
  visit?: number;
  gitStatus?: GitFileStatusCode | "pending";
  onGitRefresh?: () => void;
  onDirty: (id: string, dirty: boolean) => void;
  quote?: Quote;
  focus?: FileFocus;
}) {
  const { t } = useI18n();
  const scope = useRef<HTMLElement>(null);
  const url = workspaceUrl(projectId, file);
  const serveUrl = workspaceServeUrl(projectId, file);
  const resolveImage = useCallback(
    (href: string) =>
      workspaceImageUrl(projectId, { path: file.path, workspace: file.workspace }, href),
    [projectId, file.path, file.workspace],
  );
  const separator = windowsDirectory.test(directory) ? "\\" : "/";
  const fullPath = `${directory.endsWith(separator) ? directory : directory + separator}${file.path.replaceAll("/", separator)}`;
  const kind = previewKind(file.mimeType);
  const [sourceMode, setSourceMode] = useState(false);
  const [draft, setDraft] = useState<{ content: string; saved: string; mtimeMs: number }>();
  const dirty = draft !== undefined && draft.content !== draft.saved;
  const [previous, setMode] = useState(() =>
    previewMode(undefined, focus, visit, gitStatus, dirty),
  );
  const preview = previewMode(previous, focus, visit, gitStatus, dirty);
  if (previous !== preview) setMode(preview);
  const showDiff = preview.mode === "diff";
  const pendingDiff = preview.mode === "pending";
  const visitFocus = useMemo(
    () => preview.focus && { ...preview.focus, visit: preview.visit },
    [preview],
  );
  const htmlPreview = !showDiff && !pendingDiff && kind === "html" && !sourceMode;
  const textKind =
    !showDiff &&
    !pendingDiff &&
    (kind === "markdown" || kind === "table" || kind === "text" || (kind === "html" && sourceMode));
  const media = !showDiff && !pendingDiff && (kind === "pdf" || kind === "image" || htmlPreview);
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
  const imageError = failedMedia === revision;
  const [copied, setCopied] = useState(false);
  const [conflict, setConflict] = useState(false);
  const seenVisit = useRef(visit);
  const editing = useRef(draft);
  editing.current = draft;
  const refreshGit = useRef(onGitRefresh);
  refreshGit.current = onGitRefresh;
  useEffect(() => {
    if (seenVisit.current === visit) return;
    seenVisit.current = visit;
    const current = editing.current;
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
  }, [visit, url]);
  const write = useAction();
  const oversizedDraft =
    dirty &&
    draft.content.length * 3 > MAX_PREVIEW_BYTES &&
    utf8Encoder.encode(draft.content).length > MAX_PREVIEW_BYTES;
  const copy = useAction();
  useEffect(() => {
    onDirty(id, dirty);
    return () => onDirty(id, false);
  }, [dirty, id, onDirty]);
  useDirtyWarning(dirty);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const tooLarge = textKind && !revision && file.size > MAX_PREVIEW_BYTES;
  const mediaUrl = htmlPreview ? `${serveUrl}?refresh=${revision}` : `${url}&refresh=${revision}`;
  const loadSpreadsheet = useCallback(
    async (signal: AbortSignal) => {
      const response = await workspaceFetch(url, { signal });
      if (!response.ok) throw new Error(t("Workbook is unavailable."));
      if (Number(response.headers.get("Content-Length")) > MAX_SPREADSHEET_BYTES) {
        await response.body?.cancel();
        throw new Error(t("File is too large to preview."));
      }
      return response.arrayBuffer();
    },
    [url, t],
  );
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!textKind || tooLarge) return;
      const response = await workspaceFetch(url, { signal, cache: "no-cache" });
      if (!response.ok) throw new Error(`File is unavailable (${response.status}).`);
      if (Number(response.headers.get("Content-Length")) > MAX_PREVIEW_BYTES) {
        await response.body?.cancel();
        throw new Error("File is too large to preview.");
      }
      const mtime = response.headers.get("X-File-Mtime");
      const content = utf8Decoder.decode(await response.arrayBuffer());
      return { content, mtimeMs: mtime === null ? undefined : Number(mtime) };
    },
    [textKind, tooLarge, url],
  );
  const result = useQuery(load, revision, textKind && !tooLarge);
  const focusContent = draft ? draft.content : result.data?.content;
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
    (media ? loadedMedia !== revision : textKind && !result.error && result.data === undefined);
  function leaveEditor() {
    if (dirty && !window.confirm(t("Discard unsaved changes?"))) return false;
    setDraft(undefined);
    setConflict(false);
    return true;
  }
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
        setDraft({ saved: content, content, mtimeMs: next.mtimeMs });
        setConflict(false);
        bumpRevision();
        onGitRefresh?.();
        showToast("File saved");
      } catch (error) {
        if (error instanceof EeveeApiError && error.status === 409) setConflict(true);
        else throw error;
      }
    });
  }
  return (
    <section ref={scope} className="pane" aria-label={t("File preview")}>
      <header className="panel-tools preview-tools">
        <div className="file-breadcrumb" title={fullPath}>
          <span className="truncate">{directoryName(directory)}</span>
          <ChevronRight aria-hidden="true" />
          <h2 className="truncate" dir="auto">
            {file.path}
          </h2>
        </div>
        <button
          type="button"
          className="icon"
          aria-label={t("Refresh file")}
          title={t("Refresh file")}
          disabled={(!showDiff && kind === "download") || refreshing || draft !== undefined}
          aria-busy={refreshing}
          onClick={() => {
            bumpRevision();
            onGitRefresh?.();
          }}
        >
          <RefreshCw className={refreshing ? "motion-safe:animate-spin" : undefined} />
        </button>
        {gitStatus && gitStatus !== "pending" && gitStatus !== "D" && (
          <button
            type="button"
            className="tab file-diff-toggle"
            aria-label={showDiff ? t("Exit diff mode") : t("View Git diff")}
            title={showDiff ? t("Exit diff mode") : t("View Git diff")}
            aria-pressed={showDiff}
            disabled={write.busy}
            onClick={() => {
              if (!showDiff && draft && !leaveEditor()) return;
              setMode({ ...preview, mode: showDiff ? "file" : "diff" });
            }}
          >
            {t("Diff")}
          </button>
        )}
        {textKind && (
          <button
            type="button"
            className="icon"
            aria-label={draft ? t("Exit edit mode") : t("Edit file")}
            title={draft ? t("Exit edit mode") : t("Edit file")}
            aria-pressed={draft !== undefined}
            disabled={write.busy || (!draft && !Number.isFinite(result.data?.mtimeMs))}
            onClick={() => {
              if (draft) leaveEditor();
              else if (result.data?.mtimeMs !== undefined) {
                const { content, mtimeMs } = result.data;
                setDraft({ saved: content, content, mtimeMs });
              }
            }}
          >
            {draft ? <Eye /> : <Pencil />}
          </button>
        )}
        {draft && (
          <button
            className="primary"
            type="button"
            disabled={!dirty || write.busy || conflict || oversizedDraft}
            onClick={() => save()}
          >
            {t("Save")}
          </button>
        )}
        <button
          type="button"
          className="icon"
          aria-label={copied ? t("Path copied") : t("Copy path")}
          title={copied ? t("Path copied") : t("Copy path")}
          disabled={copy.busy}
          onClick={() =>
            void copy.run(async () => {
              await navigator.clipboard.writeText(fullPath);
              setCopied(true);
              showToast("Path copied");
            })
          }
        >
          {copied ? <Check /> : <Copy />}
        </button>
        <a
          className="icon"
          href={url}
          download={file.name}
          aria-label={t("Download {name}", { name: file.name })}
          title={t("Download file")}
        >
          <Download />
        </a>
      </header>
      {focusNotice && (
        <div className="file-diff-banner" role="status">
          {focusNotice}
        </div>
      )}
      {!showDiff && kind === "html" && (
        <div className="html-preview-modes">
          <button
            className="tab"
            type="button"
            aria-pressed={!sourceMode}
            disabled={write.busy}
            onClick={() => {
              if (leaveEditor()) setSourceMode(false);
            }}
          >
            {t("Preview")}
          </button>
          <button
            className="tab"
            type="button"
            aria-pressed={sourceMode}
            onClick={() => setSourceMode(true)}
          >
            {t("Source")}
          </button>
        </div>
      )}
      {conflict && (
        <div className="file-conflict" role="alert">
          <span>{t("File changed on disk. Reload or overwrite with your edits.")}</span>
          <button
            className="tab"
            type="button"
            disabled={write.busy}
            onClick={() => {
              setDraft(undefined);
              setConflict(false);
              bumpRevision();
            }}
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
      {pendingDiff ? (
        <Empty>{t("Loading…")}</Empty>
      ) : showDiff ? (
        <DiffView
          projectId={projectId}
          workspace={file.workspace}
          relPath={file.path}
          revision={revision}
          quoteRoot={directory}
          quote={quote}
          focus={visitFocus}
        />
      ) : (
        <>
          <ErrorLine
            message={
              copy.error ||
              write.error ||
              result.error ||
              (oversizedDraft ? t("File is too large to save.") : undefined) ||
              (imageError ? "Image is unavailable." : undefined)
            }
          />
          {kind === "download" && <Empty>{t("No preview available.")}</Empty>}
          {tooLarge && <Empty>{t("File is too large to preview.")}</Empty>}
          {kind === "pdf" && (
            <iframe
              key={mediaUrl}
              className="pdf-preview"
              title={file.name}
              src={mediaUrl}
              onLoad={() => setLoadedMedia(revision)}
            />
          )}
          {htmlPreview && (
            <iframe
              key={mediaUrl}
              className="pdf-preview"
              title={file.name}
              src={mediaUrl}
              {...htmlPreviewAttributes}
              onLoad={() => setLoadedMedia(revision)}
            />
          )}
          {kind === "image" && (
            <ImagePreview
              key={mediaUrl}
              url={mediaUrl}
              name={file.name}
              onLoad={() => setLoadedMedia(revision)}
              onError={() => {
                setLoadedMedia(revision);
                setFailedMedia(revision);
              }}
            />
          )}
          {kind === "spreadsheet" && (
            <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
              <Spreadsheet key={revision} load={loadSpreadsheet} />
            </Suspense>
          )}
          {draft ? (
            <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
              <CodeEditor
                value={draft.content}
                onChange={(content) => setDraft((current) => current && { ...current, content })}
                onSave={() => save()}
                label={t("Edit file")}
                disabled={write.busy}
                language={languageFor(file.name)}
                reveal={focusRange}
              />
            </Suspense>
          ) : (
            textKind &&
            !tooLarge &&
            !result.error &&
            (result.data === undefined ? (
              <Empty>{t("Loading…")}</Empty>
            ) : kind === "markdown" ? (
              <div className="scroll document-prose">
                <DocumentMarkdown
                  focus={focusRange}
                  source={result.data.content}
                  resolveImage={resolveImage}
                />
              </div>
            ) : kind === "table" ? (
              <TablePreview
                focus={focusRange}
                source={result.data.content}
                delimiter={file.mimeType === "text/csv" ? "," : "\t"}
              />
            ) : (
              <PreviewBoundary
                resetOn={result.data}
                fallback={<Empty>{t("Code preview is unavailable.")}</Empty>}
              >
                <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
                  <PierreCodeView
                    projectId={projectId}
                    workspace={file.workspace}
                    relPath={file.path}
                    name={file.name}
                    content={result.data.content}
                    quoteRoot={directory}
                    quote={quote}
                    focusRange={focusRange}
                  />
                </Suspense>
              </PreviewBoundary>
            ))
          )}
        </>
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
  clearFileFocus,
}: {
  project: ProjectSummary;
  documents: DocumentTabs;
  setDocuments: Dispatch<SetStateAction<DocumentTabs>>;
  active?: boolean;
  quote?: Quote;
  fileFocus?: FileFocus;
  clearFileFocus?: () => void;
}) {
  const { t } = useI18n();
  const [dirtyTabs, setDirtyTabs] = useState<ReadonlySet<string>>(() => new Set());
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

  const onDirty = useCallback((id: string, dirty: boolean) => {
    setDirtyTabs((tabs) => {
      if (tabs.has(id) === dirty) return tabs;
      const next = new Set(tabs);
      if (dirty) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const revealTab = useCallback((tab: HTMLDivElement | null) => {
    tab?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, []);
  const openExplorerFile = useCallback(
    (file: WorkspaceFile) => {
      const { workspace, ...metadata } = file;
      const workspaceId = project.workspaces[workspace];
      if (workspaceId) {
        clearFileFocus?.();
        setDocuments((current) =>
          openDocumentTab(current, { kind: "file", workspaceId, file: metadata }),
        );
      }
    },
    [clearFileFocus, project.workspaces, setDocuments],
  );
  function close(tab: DocumentTab) {
    const tabId = documentTabId(tab);
    if (dirtyTabs.has(tabId) && !window.confirm(t("Discard unsaved changes?"))) return;
    setDocuments((current) => closeDocumentTab(current, tabId));
  }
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
          onClick={() => setDocuments((current) => ({ ...current, active: null }))}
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
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      close(tab);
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
                  onClick={() => close(tab)}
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
          gitByWorkspace={gitByWorkspace}
          onRefreshGit={refreshGit}
          open={openExplorerFile}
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
          <div key={id} className="pane" hidden={!selected}>
            <PanelBoundary resetKeys={[project.id, documents.active]}>
              <FilePreview
                projectId={project.id}
                directory={tab.workspaceId}
                file={file}
                id={id}
                gitStatus={!gitQuery.data && !gitQuery.error ? "pending" : gitStatus}
                onGitRefresh={wsGit?.isGitRepo ? refreshGit : undefined}
                onDirty={onDirty}
                quote={quote}
                visit={tab.visit}
                focus={fileFocus && fileFocusMatchesFile(fileFocus, file) ? fileFocus : undefined}
              />
            </PanelBoundary>
          </div>
        ) : null;
      })}
    </>
  );
}
