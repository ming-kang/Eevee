import {
  type GitFileStatusCode,
  MAX_PREVIEW_BYTES,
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
  parseTable,
  previewKind,
  workspaceImageUrl,
  workspaceServeUrl,
  workspaceUrl,
} from "./preview.ts";
import type { Quote } from "./quote.ts";
import { SelectionQuote } from "./selection-quote.tsx";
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

const Table = memo(function Table({
  source,
  delimiter,
}: {
  source: string;
  delimiter: "," | "\t";
}) {
  const { t } = useI18n();
  const rows = useMemo(() => parseTable(source, delimiter, 251), [source, delimiter]);
  const [headers, ...body] = rows;
  if (!headers) return <Empty>{t("Empty table.")}</Empty>;
  return (
    <div className="table-preview scroll">
      <table>
        <thead>
          <tr>
            {headers.map((cell, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: table columns follow file order.
              <th scope="col" key={`${index}:${cell}`}>
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.slice(0, 249).map((row, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: table rows follow file order.
            <tr key={`${index}:${row[0]}`}>
              {row.map((cell, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: table cells follow file order.
                <td key={`${index}:${cell}`}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > 250 && <Empty>{t("Showing the first 250 rows.")}</Empty>}
    </div>
  );
});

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
  projectId: string;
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
  projectId: string;
  file: WorkspaceFile;
  directory: string;
  id: string;
  visit?: number;
  gitStatus?: GitFileStatusCode;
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
  const [diffMode, setDiffMode] = useState(gitStatus === "D");
  const showDiff = Boolean(gitStatus) && (diffMode || gitStatus === "D");
  const htmlPreview = !showDiff && kind === "html" && !sourceMode;
  const textKind =
    !showDiff &&
    (kind === "markdown" || kind === "table" || kind === "text" || (kind === "html" && sourceMode));
  const media = !showDiff && (kind === "pdf" || kind === "image" || htmlPreview);
  const [revision, setRevision] = useState(0);
  const [loadedMedia, setLoadedMedia] = useState(-1);
  const [imageError, setImageError] = useState(false);
  const [copied, setCopied] = useState(false);
  const [draft, setDraft] = useState<{ content: string; saved: string; mtimeMs: number }>();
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
      setImageError(false);
      setRevision((value) => value + 1);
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
  const dirty = draft !== undefined && draft.content !== draft.saved;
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
  const appliedHeadFocus = useRef<string | undefined>(undefined);
  const focusStart = focus?.start;
  const focusEnd = focus?.end;
  const focusExcerpt = focus?.excerpt;
  const focusRevision = focus?.revision;
  const focusDiff = focus?.diff;
  useEffect(() => {
    if (!focus || (focusRevision !== "HEAD" && !focusDiff)) return;
    if (!gitStatus) return;
    const key = `${focus.workspace}:${focus.path}:${focusStart ?? ""}-${focusEnd ?? ""}:${focusExcerpt ?? ""}:${focusDiff ?? ""}`;
    if (appliedHeadFocus.current === key) return;
    appliedHeadFocus.current = key;
    if (dirty || gitStatus === "D") return;
    setDiffMode(true);
  }, [dirty, focus, focusDiff, focusEnd, focusExcerpt, focusRevision, focusStart, gitStatus]);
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
    if (!focus || focusRevision === "HEAD" || showDiff || focusContent === undefined) {
      return undefined;
    }
    return resolveFileFocus(focusContent, {
      start: focusStart,
      end: focusEnd,
      excerpt: focusExcerpt,
    });
  }, [focus, focusContent, focusEnd, focusExcerpt, focusRevision, focusStart, showDiff]);
  const focusRange =
    focusResolution?.kind === "match"
      ? { start: focusResolution.start, end: focusResolution.end }
      : undefined;
  const focusHasTarget =
    focus !== undefined &&
    (focusStart !== undefined || focusEnd !== undefined || (focusExcerpt?.trim() ?? "") !== "");
  const deliveryNotice =
    focus?.deliveredAt === undefined
      ? undefined
      : dirty || (result.data?.mtimeMs !== undefined && result.data.mtimeMs > focus.deliveredAt)
        ? t("File modified after delivery. Showing the current version.")
        : !textKind || result.data?.mtimeMs === undefined
          ? t("Current workspace file, not a snapshot.")
          : undefined;
  const focusNotice =
    deliveryNotice ??
    (focus === undefined
      ? undefined
      : focusRevision === "HEAD"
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
  useEffect(() => {
    if (
      !focus ||
      showDiff ||
      draft ||
      (kind !== "markdown" && kind !== "table") ||
      focusResolution?.kind !== "match" ||
      focusContent === undefined
    ) {
      return;
    }
    const excerptText = focusContent
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .slice(focusResolution.start - 1, focusResolution.end)
      .join("\n");
    const collapse = (value: string) => value.replace(/\s+/g, " ").trim();
    const full = collapse(excerptText);
    const firstLine = excerptText.split("\n").map(collapse).find(Boolean) ?? full;
    const candidates = scope.current?.querySelectorAll(
      "p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, td, th",
    );
    if (!candidates) return;
    let element: Element | undefined;
    if (full) {
      for (const candidate of candidates) {
        if (collapse(candidate.textContent ?? "").includes(full)) {
          element = candidate;
          break;
        }
      }
    }
    if (!element && firstLine) {
      for (const candidate of candidates) {
        if (collapse(candidate.textContent ?? "").includes(firstLine)) {
          element = candidate;
          break;
        }
      }
    }
    element?.scrollIntoView({ block: "nearest" });
  }, [draft, focus, focusContent, focusResolution, kind, showDiff]);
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
        setRevision((current) => current + 1);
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
            setImageError(false);
            setRevision((current) => current + 1);
            onGitRefresh?.();
          }}
        >
          <RefreshCw className={refreshing ? "motion-safe:animate-spin" : undefined} />
        </button>
        {gitStatus && gitStatus !== "D" && (
          <button
            type="button"
            className="tab file-diff-toggle"
            aria-label={showDiff ? t("Exit diff mode") : t("View Git diff")}
            title={showDiff ? t("Exit diff mode") : t("View Git diff")}
            aria-pressed={showDiff}
            disabled={write.busy}
            onClick={() => {
              if (!showDiff && draft && !leaveEditor()) return;
              setDiffMode((current) => !current);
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
              setRevision((current) => current + 1);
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
      {showDiff ? (
        <DiffView
          projectId={projectId}
          workspace={file.workspace}
          relPath={file.path}
          revision={revision}
          quoteRoot={directory}
          quote={quote}
          focus={focus}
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
                setImageError(true);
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
                <DocumentMarkdown source={result.data.content} resolveImage={resolveImage} />
              </div>
            ) : kind === "table" ? (
              <Table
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
}: {
  project: ProjectSummary;
  documents: DocumentTabs;
  setDocuments: Dispatch<SetStateAction<DocumentTabs>>;
  active?: boolean;
  quote?: Quote;
  fileFocus?: FileFocus;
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
        setDocuments((current) =>
          openDocumentTab(current, { kind: "file", workspaceId, file: metadata }),
        );
      }
    },
    [project.workspaces, setDocuments],
  );
  function close(tab: DocumentTab) {
    const tabId = documentTabId(tab);
    if (dirtyTabs.has(tabId) && !window.confirm(t("Discard unsaved changes?"))) return;
    setDocuments((current) => closeDocumentTab(current, tabId));
  }
  return (
    <>
      <nav className="document-tabs" aria-label={t("Open documents")}>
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
                gitStatus={gitStatus}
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
