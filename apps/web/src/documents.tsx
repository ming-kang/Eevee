import {
  type GitFileStatusCode,
  MAX_PREVIEW_BYTES,
  type Note,
  type ProjectSummary,
  type WorkspaceFile,
  type WorkspaceGitEntry,
} from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  File,
  FileText,
  Folder,
  FolderOpen,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import {
  type Dispatch,
  lazy,
  type SetStateAction,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery } from "./api.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import { selectedSource } from "./document-quote.ts";
import {
  closeDocumentTab,
  type DocumentTab,
  type DocumentTabs,
  documentTabId,
  openDocumentTab,
} from "./document-tabs.ts";
import {
  buildFileTree,
  collectDirtyFolders,
  type FileTreeNode,
  filterFileTree,
  parseUnifiedDiff,
  splitFilePath,
} from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { ImagePreview } from "./image-preview.tsx";
import { Code, DocumentMarkdown } from "./markdown.tsx";
import {
  htmlPreviewAttributes,
  languageFor,
  parseTable,
  previewKind,
  workspaceImageUrl,
  workspaceServeUrl,
  workspaceUrl,
} from "./preview.ts";
import { anchoredQuote } from "./quote.ts";
import { Select } from "./select.tsx";
import { SelectionQuote } from "./selection-quote.tsx";
import { showToast } from "./toast.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

const CodeEditor = lazy(() => import("./code-editor.tsx"));
const Spreadsheet = lazy(() => import("./spreadsheet.tsx"));

function useDirtyWarning(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
}

function NoteEditor({
  projectId,
  note,
  onDirty,
  quote,
}: {
  projectId: string;
  note: Note;
  onDirty: (id: string, dirty: boolean) => void;
  quote?: (text: string) => void;
}) {
  const { t } = useI18n();
  const scope = useRef<HTMLFormElement>(null);
  const [base, setBase] = useState(note);
  const [title, setTitle] = useState(note.title);
  const [content, setContent] = useState(note.content);
  const [preview, setPreview] = useState(false);
  const action = useAction();
  const dirty = title !== base.title || content !== base.content;
  useEffect(() => {
    if (!dirty && note.updatedAt > base.updatedAt) {
      setBase(note);
      setTitle(note.title);
      setContent(note.content);
    }
  }, [note, dirty, base.updatedAt]);
  useEffect(() => {
    onDirty(note.id, dirty);
    return () => onDirty(note.id, false);
  }, [onDirty, note.id, dirty]);
  useDirtyWarning(dirty);
  function save() {
    if (!dirty || !title.trim() || action.busy) return;
    void action.run(async () => {
      const result = await api.updateNote(projectId, note.id, { title: title.trim(), content });
      setBase(result.note);
      setTitle(result.note.title);
      setContent(result.note.content);
      showToast("Note saved");
    });
  }
  return (
    <form
      ref={scope}
      className="pane"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      onKeyDown={(event) => {
        if (!event.defaultPrevented && (event.metaKey || event.ctrlKey) && event.key === "s") {
          event.preventDefault();
          save();
        }
      }}
    >
      <div className="panel-tools">
        <input
          name="noteTitle"
          className="note-title"
          aria-label={t("Note title")}
          value={title}
          disabled={action.busy}
          onChange={(event) => setTitle(event.target.value)}
          required
        />
        <button
          type="button"
          className="icon"
          aria-label={preview ? t("Edit Markdown") : t("Preview Markdown")}
          title={preview ? t("Edit Markdown") : t("Preview Markdown")}
          aria-pressed={preview}
          onClick={() => setPreview(!preview)}
        >
          {preview ? <Pencil /> : <Eye />}
        </button>
        <button type="submit" className="primary" disabled={!dirty || action.busy || !title.trim()}>
          {t("Save")}
        </button>
        <button
          type="button"
          className="icon"
          aria-label={t("Delete note")}
          title={t("Delete note")}
          disabled={action.busy}
          onClick={() => {
            if (!window.confirm(t("Delete this note?"))) return;
            void action.run(async () => {
              await api.deleteNote(projectId, note.id);
              showToast("Note deleted");
            });
          }}
        >
          <Trash2 />
        </button>
      </div>
      <ErrorLine message={action.error} />
      {preview ? (
        <div className="scroll document-prose">
          <DocumentMarkdown source={content} />
        </div>
      ) : (
        <Suspense fallback={<Empty>{t("Loading…")}</Empty>}>
          <CodeEditor
            value={content}
            onChange={setContent}
            onSave={save}
            language="markdown"
            label={t("Note Markdown")}
            hint={t("Write a note…")}
            disabled={action.busy}
          />
        </Suspense>
      )}
      {quote && (
        <SelectionQuote
          scope={scope}
          quote={quote}
          format={(range, text) =>
            anchoredQuote(
              { kind: "note", id: note.id, title: base.title },
              selectedSource(range, text).text,
            )
          }
        />
      )}
    </form>
  );
}

function Table({ source, delimiter }: { source: string; delimiter: "," | "\t" }) {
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
}

const MAX_SPREADSHEET_BYTES = 16 * MAX_PREVIEW_BYTES;
const windowsDirectory = /^(?:[a-z]:|\\\\)/i;
const directoryName = (directory: string) =>
  directoryBreadcrumbs(directory).at(-1)?.name ?? directory;

type WorkspaceGitLookup = {
  readonly isGitRepo: boolean;
  readonly statusByPath: ReadonlyMap<string, GitFileStatusCode>;
  readonly dirtyFolders: ReadonlySet<string>;
  readonly entries: readonly WorkspaceGitEntry[];
};

function DiffView({
  projectId,
  file,
  revision,
}: {
  projectId: string;
  file: WorkspaceFile;
  revision: number;
}) {
  const { t } = useI18n();
  const loadDiff = useCallback(
    (signal: AbortSignal) =>
      api.getWorkspaceGitDiff(projectId, { workspace: file.workspace, relPath: file.path }, signal),
    [projectId, file.workspace, file.path],
  );
  const diffResult = useQuery(loadDiff, revision);
  const lines = useMemo(
    () => (diffResult.data?.diff ? parseUnifiedDiff(diffResult.data.diff) : []),
    [diffResult.data?.diff],
  );

  if (diffResult.error) return <ErrorLine message={diffResult.error} />;
  if (!diffResult.data) return <Empty>{t("Loading…")}</Empty>;
  if (diffResult.data.binary) return <Empty>{t("Binary file changed.")}</Empty>;
  if (!lines.length) return <Empty>{t("No changes.")}</Empty>;

  return (
    <>
      {diffResult.data.truncated && (
        <div className="file-diff-banner">{t("Diff truncated at 512 KiB.")}</div>
      )}
      <section className="diff-view scroll" aria-label={t("Diff")}>
        <table className="diff-table">
          <tbody>
            {lines.map((line, index) => {
              const key = `${index}:${line.kind}`;
              if (line.kind === "hunk" || line.kind === "meta") {
                return (
                  <tr className="diff-line" data-kind={line.kind} key={key}>
                    <td colSpan={4}>{line.text}</td>
                  </tr>
                );
              }
              const oldNum = line.kind === "add" ? "" : String(line.oldLine);
              const newNum = line.kind === "del" ? "" : String(line.newLine);
              const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
              return (
                <tr
                  className="diff-line"
                  data-kind={line.kind}
                  data-line={line.kind === "del" ? line.oldLine : line.newLine}
                  key={key}
                >
                  <td className="diff-gutter">{oldNum}</td>
                  <td className="diff-gutter">{newNum}</td>
                  <td className="diff-sign" aria-hidden="true">
                    {sign}
                  </td>
                  <td className="diff-code">{line.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </>
  );
}

function FilePreview({
  projectId,
  file,
  directory,
  id,
  gitStatus,
  onGitRefresh,
  onDirty,
  quote,
}: {
  projectId: string;
  file: WorkspaceFile;
  directory: string;
  id: string;
  gitStatus?: GitFileStatusCode;
  onGitRefresh?: () => void;
  onDirty: (id: string, dirty: boolean) => void;
  quote?: (text: string) => void;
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
  const write = useAction();
  const dirty = draft !== undefined && draft.content !== draft.saved;
  const oversizedDraft =
    dirty && new TextEncoder().encode(draft.content).length > MAX_PREVIEW_BYTES;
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
      const response = await fetch(url, { signal });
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
      const response = await fetch(url, { signal, cache: "no-cache" });
      if (!response.ok) throw new Error(`File is unavailable (${response.status}).`);
      if (Number(response.headers.get("Content-Length")) > MAX_PREVIEW_BYTES) {
        await response.body?.cancel();
        throw new Error("File is too large to preview.");
      }
      const mtime = response.headers.get("X-File-Mtime");
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await response.arrayBuffer(),
      );
      return { content, mtimeMs: mtime === null ? undefined : Number(mtime) };
    },
    [textKind, tooLarge, url],
  );
  const result = useQuery(load, revision);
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
        <DiffView projectId={projectId} file={file} revision={revision} />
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
              <div className="scroll inset">
                <Code source={result.data.content} language={languageFor(file.name)} />
              </div>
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
            return anchoredQuote(
              {
                kind: "file",
                path: file.label || file.path,
                ...(start === undefined ? {} : { start, end }),
              },
              source,
            );
          }}
        />
      )}
    </section>
  );
}

export function Documents({
  project,
  notes,
  documents,
  setDocuments,
  active = true,
  quote,
}: {
  project: ProjectSummary;
  notes: Note[];
  documents: DocumentTabs;
  setDocuments: Dispatch<SetStateAction<DocumentTabs>>;
  active?: boolean;
  quote?: (text: string) => void;
}) {
  const { t } = useI18n();
  const [dirtyTabs, setDirtyTabs] = useState<ReadonlySet<string>>(() => new Set());
  const [gitRevision, setGitRevision] = useState(0);
  const refreshGit = useCallback(() => setGitRevision((current) => current + 1), []);
  const loadGitStatus = useCallback(
    (signal: AbortSignal) => api.getProjectGitStatus(project.id, signal),
    [project.id],
  );
  const gitQuery = useQuery(loadGitStatus, project.updatedAt + gitRevision, active);
  const gitByWorkspace = useMemo(() => {
    const map = new Map<number, WorkspaceGitLookup>();
    for (const ws of gitQuery.data?.workspaces ?? []) {
      const statusByPath = new Map<string, GitFileStatusCode>();
      for (const entry of ws.entries) {
        statusByPath.set(entry.relPath, entry.status);
      }
      map.set(ws.workspace, {
        isGitRepo: ws.isGitRepo,
        statusByPath,
        dirtyFolders: ws.isGitRepo ? collectDirtyFolders(statusByPath.keys()) : new Set(),
        entries: ws.entries,
      });
    }
    return map;
  }, [gitQuery.data]);
  const onDirty = useCallback((id: string, dirty: boolean) => {
    setDirtyTabs((tabs) => {
      if (tabs.has(id) === dirty) return tabs;
      const next = new Set(tabs);
      if (dirty) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const revealTab = useCallback((button: HTMLButtonElement | null) => {
    button?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);
  function close(tab: DocumentTab) {
    if (
      dirtyTabs.has(tab.kind === "note" ? tab.noteId : documentTabId(tab)) &&
      !window.confirm(t("Discard unsaved changes?"))
    )
      return;
    setDocuments((current) => closeDocumentTab(current, documentTabId(tab)));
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
            const title =
              tab.kind === "note"
                ? (notes.find((note) => note.id === tab.noteId)?.title ?? "Note")
                : tab.file.name;
            const selected = documents.active === id;
            const dirty = dirtyTabs.has(tab.kind === "note" ? tab.noteId : id);
            const Icon = tab.kind === "note" ? FileText : File;
            return (
              <div className="document-tab" key={id} data-active={selected}>
                <button
                  ref={selected ? revealTab : undefined}
                  type="button"
                  aria-pressed={selected}
                  title={tab.kind === "note" ? title : tab.file.label}
                  onClick={() => setDocuments((current) => ({ ...current, active: id }))}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault();
                      close(tab);
                    }
                  }}
                >
                  <Icon />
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
      <FileBrowser
        project={project}
        hidden={documents.active !== null}
        active={active && documents.active === null}
        gitByWorkspace={gitByWorkspace}
        open={(file) => {
          const { workspace, ...metadata } = file;
          const workspaceId = project.workspaces[workspace];
          if (workspaceId) {
            setDocuments((current) =>
              openDocumentTab(current, { kind: "file", workspaceId, file: metadata }),
            );
          }
        }}
      />
      {documents.tabs.map((tab) => {
        const id = documentTabId(tab);
        const selected = id === documents.active;
        if (tab.kind === "note") {
          const note = notes.find((item) => item.id === tab.noteId);
          return (
            <div className="pane" key={id} hidden={!selected}>
              {note ? (
                <NoteEditor projectId={project.id} note={note} onDirty={onDirty} quote={quote} />
              ) : (
                <Empty>{t("Loading note…")}</Empty>
              )}
            </div>
          );
        }
        const workspace = project.workspaces.indexOf(tab.workspaceId);
        const wsGit = workspace >= 0 ? gitByWorkspace.get(workspace) : undefined;
        const gitStatus = wsGit?.isGitRepo ? wsGit.statusByPath.get(tab.file.path) : undefined;
        return (selected || dirtyTabs.has(id)) && workspace >= 0 ? (
          <div key={id} className="pane" hidden={!selected}>
            <FilePreview
              projectId={project.id}
              directory={tab.workspaceId}
              file={{ ...tab.file, workspace }}
              id={id}
              gitStatus={gitStatus}
              onGitRefresh={wsGit?.isGitRepo ? refreshGit : undefined}
              onDirty={onDirty}
              quote={quote}
            />
          </div>
        ) : null;
      })}
    </>
  );
}

function FileRow({
  file,
  name,
  directory,
  gitStatus,
  open,
}: {
  file: WorkspaceFile;
  name: string;
  directory?: string;
  gitStatus?: GitFileStatusCode;
  open: (file: WorkspaceFile) => void;
}) {
  return (
    <button type="button" className="row file-row" title={file.path} onClick={() => open(file)}>
      {previewKind(file.mimeType) === "download" ? <File /> : <FileText />}
      <span className="min-w-0 grow">
        <span className="block truncate">{name}</span>
        {directory && <span className="file-result-path truncate">{directory}</span>}
      </span>
      {gitStatus && (
        <span className="git-badge" data-git={gitStatus}>
          {gitStatus}
        </span>
      )}
    </button>
  );
}

function FileFolder({
  name,
  title,
  expanded,
  hasChanges,
  toggle,
  children,
}: {
  name: string;
  title: string;
  expanded: boolean;
  hasChanges?: boolean;
  toggle: () => void;
  children: React.ReactNode;
}) {
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const Icon = expanded ? FolderOpen : Folder;
  return (
    <>
      <button
        type="button"
        className="row file-folder"
        title={title}
        aria-expanded={expanded}
        onClick={toggle}
      >
        <Chevron />
        <Icon />
        <span className="truncate">{name}</span>
        {hasChanges && <span className="git-folder-dot" aria-hidden="true" />}
      </button>
      {expanded && <div className="file-branches">{children}</div>}
    </>
  );
}

function FileBranches({
  nodes,
  expanded,
  git,
  toggle,
  open,
}: {
  nodes: FileTreeNode<WorkspaceFile>[];
  expanded: (path: string) => boolean;
  git?: WorkspaceGitLookup;
  toggle: (path: string) => void;
  open: (file: WorkspaceFile) => void;
}) {
  return nodes.map((node) =>
    node.kind === "file" ? (
      <FileRow
        key={node.path}
        file={node.file}
        name={node.name}
        gitStatus={git?.isGitRepo ? git.statusByPath.get(node.file.path) : undefined}
        open={open}
      />
    ) : (
      <FileFolder
        key={node.path}
        name={node.name}
        title={node.path}
        expanded={expanded(node.path)}
        hasChanges={git?.isGitRepo ? git.dirtyFolders.has(node.path) : undefined}
        toggle={() => toggle(node.path)}
      >
        <FileBranches
          nodes={node.children}
          expanded={expanded}
          git={git}
          toggle={toggle}
          open={open}
        />
      </FileFolder>
    ),
  );
}

const FILE_LIMIT = 100;

function syntheticDeletedFile(
  workspace: number,
  directory: string,
  relPath: string,
  prefixed: boolean,
): WorkspaceFile {
  const { name, directory: relDir } = splitFilePath(relPath);
  const rootName = directoryName(directory);
  return {
    workspace,
    path: relPath,
    name,
    dir: prefixed ? (relDir ? `${rootName}/${relDir}` : rootName) : relDir,
    label: prefixed ? `${rootName}/${relPath}` : relPath,
    mimeType: "text/plain",
    size: 0,
  };
}

function FileBrowser({
  project,
  hidden,
  active,
  gitByWorkspace,
  open,
}: {
  project: ProjectSummary;
  hidden: boolean;
  active: boolean;
  gitByWorkspace: ReadonlyMap<number, WorkspaceGitLookup>;
  open: (file: WorkspaceFile) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const folderKey = `eevee:file-folders:${project.id}`;
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(folderKey) ?? "[]");
      if (Array.isArray(saved)) return new Set(saved.filter((key) => typeof key === "string"));
    } catch {}
    return new Set();
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(folderKey, JSON.stringify([...toggled]));
    } catch {}
  }, [folderKey, toggled]);
  const selectedIndex = project.workspaces.indexOf(workspacePath);
  const selectedWorkspace = project.workspaces[selectedIndex];
  const needle = query.trim();
  const searching = needle.length > 0;
  const changedCount = useMemo(() => {
    let total = 0;
    for (const [workspace, info] of gitByWorkspace) {
      if (!info.isGitRepo) continue;
      if (selectedIndex >= 0 && workspace !== selectedIndex) continue;
      total += info.entries.length;
    }
    return total;
  }, [gitByWorkspace, selectedIndex]);
  const filterChanged = changedOnly && changedCount > 0;
  const loadTrees = useCallback(
    async (signal: AbortSignal) => {
      return Promise.all(
        project.workspaces.map(async (directory, workspace) => {
          const { files } = await api.listProjectFiles(project.id, {
            workspace,
            limit: FILE_LIMIT,
            signal,
          });
          return {
            directory,
            workspace,
            files,
            nodes: buildFileTree(files),
            limited: files.length === FILE_LIMIT,
          };
        }),
      );
    },
    [project.id, project.workspaces],
  );
  const trees = useQuery(loadTrees, project.updatedAt, active);
  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(needle), 150);
    return () => clearTimeout(timer);
  }, [needle]);
  const loadSearch = useCallback(
    async (signal: AbortSignal) => {
      if (!settledQuery) return undefined;
      const { files } = await api.listProjectFiles(project.id, {
        q: settledQuery,
        ...(selectedIndex < 0 ? {} : { workspace: selectedIndex }),
        limit: FILE_LIMIT,
        signal,
      });
      return { query: settledQuery, workspace: selectedIndex, files };
    },
    [project.id, selectedIndex, settledQuery],
  );
  const search = useQuery(loadSearch, project.updatedAt, active && Boolean(settledQuery));
  const resultFiles = useMemo(() => {
    const raw =
      search.data?.query === needle && search.data.workspace === selectedIndex
        ? search.data.files
        : undefined;
    if (!raw || !filterChanged) return raw;
    return raw.filter((file) => {
      const wsGit = gitByWorkspace.get(file.workspace);
      return Boolean(wsGit?.isGitRepo && wsGit.statusByPath.has(file.path));
    });
  }, [search.data, needle, selectedIndex, filterChanged, gitByWorkspace]);
  const visibleTrees = useMemo(() => {
    const base = trees.data?.filter(
      ({ workspace }) => selectedIndex < 0 || workspace === selectedIndex,
    );
    if (!base || !filterChanged) return base;
    const prefixed = project.workspaces.length > 1;
    return base
      .map((tree) => {
        const wsGit = gitByWorkspace.get(tree.workspace);
        if (!wsGit?.isGitRepo || wsGit.entries.length === 0) {
          return { ...tree, nodes: [] as FileTreeNode<WorkspaceFile>[], limited: false };
        }
        const existing = new Set(tree.files.map((file) => file.path));
        const deletedFiles = wsGit.entries
          .filter((entry) => entry.status === "D" && !existing.has(entry.relPath))
          .map((entry) =>
            syntheticDeletedFile(tree.workspace, tree.directory, entry.relPath, prefixed),
          );
        const combined = deletedFiles.length
          ? buildFileTree([...tree.files, ...deletedFiles])
          : tree.nodes;
        return {
          ...tree,
          nodes: filterFileTree(combined, (file) => wsGit.statusByPath.has(file.path)),
          limited: false,
        };
      })
      .filter((tree) => tree.nodes.length > 0);
  }, [trees.data, selectedIndex, filterChanged, gitByWorkspace, project.workspaces.length]);
  function toggle(directory: string, path: string) {
    const key = JSON.stringify([directory, path]);
    setToggled((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }
  return (
    <section className="pane" hidden={hidden} aria-label={t("Workspace files")}>
      {project.workspaces.length > 1 && (
        <div className="workspace-switcher">
          <div className="flex items-center gap-2">
            <Folder className="size-4 shrink-0 text-muted" aria-hidden="true" />
            <Select
              variant="compact"
              className="min-w-0 flex-1"
              ariaLabel={t("Switch workspace")}
              value={selectedWorkspace ?? ""}
              options={[
                { value: "", label: t("All workspaces") },
                ...project.workspaces.map((directory) => ({
                  value: directory,
                  label: directoryName(directory),
                  title: directory,
                })),
              ]}
              onChange={setWorkspacePath}
            />
          </div>
          {selectedWorkspace && (
            <div className="workspace-path truncate" title={selectedWorkspace}>
              {selectedWorkspace}
            </div>
          )}
        </div>
      )}
      <div className="panel-tools search">
        <Search />
        <input
          type="search"
          name="workspaceFileSearch"
          aria-label={t("Search workspace files")}
          placeholder={t("Search files…")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {changedCount > 0 && (
          <button
            type="button"
            className="git-changed-chip"
            aria-label={t("Show only changed files")}
            aria-pressed={filterChanged}
            onClick={() => setChangedOnly((current) => !current)}
          >
            {t("Changed ({count})", { count: changedCount })}
          </button>
        )}
      </div>
      <div className="scroll file-list">
        {searching ? (
          <>
            <ErrorLine message={needle === settledQuery ? search.error : undefined} />
            {!resultFiles && !(needle === settledQuery && search.error) && (
              <Empty>{t("Loading…")}</Empty>
            )}
            {resultFiles?.length === 0 && <Empty>{t("No files found.")}</Empty>}
            {project.workspaces.map((directory, index) => {
              const matches = resultFiles?.filter(({ workspace }) => workspace === index);
              if (!matches?.length) return null;
              const wsGit = gitByWorkspace.get(index);
              return (
                <section key={directory} className="file-group">
                  {project.workspaces.length > 1 && selectedIndex < 0 && (
                    <h2 title={directory}>
                      <Folder /> <span className="truncate">{directoryName(directory)}</span>
                    </h2>
                  )}
                  {matches.map((file) => {
                    const { name, directory } = splitFilePath(file.path);
                    return (
                      <FileRow
                        key={file.path}
                        file={file}
                        name={name}
                        directory={directory}
                        gitStatus={wsGit?.isGitRepo ? wsGit.statusByPath.get(file.path) : undefined}
                        open={open}
                      />
                    );
                  })}
                </section>
              );
            })}
            {resultFiles?.length === FILE_LIMIT && <Empty>{t("Showing 100 matches.")}</Empty>}
          </>
        ) : (
          <>
            <ErrorLine message={trees.error} />
            {!visibleTrees && !trees.error && <Empty>{t("Loading…")}</Empty>}
            {visibleTrees?.length === 0 && <Empty>{t("No files found.")}</Empty>}
            {visibleTrees?.map(({ directory, workspace, nodes, limited }) => {
              const wsGit = gitByWorkspace.get(workspace);
              const changed = (path: string) =>
                filterChanged ? true : toggled.has(JSON.stringify([directory, path]));
              return (
                <section key={directory} className="file-group">
                  <FileFolder
                    name={directoryName(directory)}
                    title={directory}
                    expanded={filterChanged ? true : !toggled.has(JSON.stringify([directory, ""]))}
                    hasChanges={wsGit?.isGitRepo ? wsGit.dirtyFolders.has("") : undefined}
                    toggle={() => toggle(directory, "")}
                  >
                    {!nodes.length && <Empty>{t("No files found.")}</Empty>}
                    <FileBranches
                      nodes={nodes}
                      expanded={changed}
                      git={wsGit}
                      toggle={(path) => toggle(directory, path)}
                      open={open}
                    />
                    {limited && <Empty>{t("Showing 100 matches.")}</Empty>}
                  </FileFolder>
                </section>
              );
            })}
          </>
        )}
      </div>
    </section>
  );
}
