import type { Note, ProjectSummary, WorkspaceFile } from "@eevee/protocol";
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
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery } from "./api.ts";
import { directoryBreadcrumbs } from "./directory-browser-core.ts";
import {
  closeDocumentTab,
  type DocumentTab,
  type DocumentTabs,
  documentTabId,
  openDocumentTab,
} from "./document-tabs.ts";
import { buildFileTree, type FileTreeNode, splitFilePath } from "./file-tree.ts";
import { useI18n } from "./i18n.tsx";
import { Code, Markdown } from "./markdown.tsx";
import {
  htmlPreviewAttributes,
  languageFor,
  parseTable,
  previewKind,
  workspaceUrl,
} from "./preview.ts";
import { Select } from "./select.tsx";
import { showToast } from "./toast.tsx";
import { Empty, ErrorLine } from "./ui.tsx";

function NoteEditor({
  projectId,
  note,
  onDirty,
}: {
  projectId: string;
  note: Note;
  onDirty: (id: string, dirty: boolean) => void;
}) {
  const { t } = useI18n();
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
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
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
      className="pane"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "s") {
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
          <Markdown source={content} />
        </div>
      ) : (
        <textarea
          name="noteContent"
          className="note-editor"
          aria-label={t("Note Markdown")}
          placeholder={t("Write a note…")}
          value={content}
          disabled={action.busy}
          onChange={(event) => setContent(event.target.value)}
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

const MAX_PREVIEW_BYTES = 1024 * 1024;
const windowsDirectory = /^(?:[a-z]:|\\\\)/i;
const directoryName = (directory: string) =>
  directoryBreadcrumbs(directory).at(-1)?.name ?? directory;

function FilePreview({
  projectId,
  file,
  directory,
}: {
  projectId: string;
  file: WorkspaceFile;
  directory: string;
}) {
  const { t } = useI18n();
  const url = workspaceUrl(projectId, file);
  const separator = windowsDirectory.test(directory) ? "\\" : "/";
  const fullPath = `${directory.endsWith(separator) ? directory : directory + separator}${file.path.replaceAll("/", separator)}`;
  const kind = previewKind(file.mimeType);
  const [sourceMode, setSourceMode] = useState(false);
  const htmlPreview = kind === "html" && !sourceMode;
  const textKind =
    kind === "markdown" || kind === "table" || kind === "text" || (kind === "html" && sourceMode);
  const media = kind === "pdf" || kind === "image" || htmlPreview;
  const [revision, setRevision] = useState(0);
  const [loadedMedia, setLoadedMedia] = useState(-1);
  const [imageError, setImageError] = useState(false);
  const [copied, setCopied] = useState(false);
  const copy = useAction();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const tooLarge = textKind && !revision && file.size > MAX_PREVIEW_BYTES;
  const mediaUrl = revision ? `${url}&refresh=${revision}` : url;
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!textKind || tooLarge) return "";
      const response = await fetch(url, { signal, cache: "no-cache" });
      if (!response.ok) throw new Error(`File is unavailable (${response.status}).`);
      if (Number(response.headers.get("Content-Length")) > MAX_PREVIEW_BYTES) {
        await response.body?.cancel();
        throw new Error("File is too large to preview.");
      }
      return response.text();
    },
    [textKind, tooLarge, url],
  );
  const result = useQuery(load, revision);
  const refreshing =
    revision > 0 && (media ? loadedMedia !== revision : !result.error && result.data === undefined);
  return (
    <section className="pane" aria-label={t("File preview")}>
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
          disabled={kind === "download" || refreshing}
          aria-busy={refreshing}
          onClick={() => {
            setImageError(false);
            setRevision((current) => current + 1);
          }}
        >
          <RefreshCw className={refreshing ? "motion-safe:animate-spin" : undefined} />
        </button>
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
      {kind === "html" && (
        <div className="html-preview-modes">
          <button
            className="tab"
            type="button"
            aria-pressed={!sourceMode}
            onClick={() => setSourceMode(false)}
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
      <ErrorLine
        message={copy.error || result.error || (imageError ? "Image is unavailable." : undefined)}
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
        <div className="image-preview scroll">
          <img
            key={mediaUrl}
            src={mediaUrl}
            alt={file.name}
            onLoad={() => setLoadedMedia(revision)}
            onError={() => {
              setLoadedMedia(revision);
              setImageError(true);
            }}
          />
        </div>
      )}
      {textKind &&
        !tooLarge &&
        !result.error &&
        (result.data === undefined ? (
          <Empty>{t("Loading…")}</Empty>
        ) : kind === "markdown" ? (
          <div className="scroll document-prose">
            <Markdown source={result.data} />
          </div>
        ) : kind === "table" ? (
          <Table source={result.data} delimiter={file.mimeType === "text/csv" ? "," : "\t"} />
        ) : (
          <div className="scroll inset">
            <Code source={result.data} language={languageFor(file.name)} />
          </div>
        ))}
    </section>
  );
}

export function Documents({
  project,
  notes,
  documents,
  setDocuments,
}: {
  project: ProjectSummary;
  notes: Note[];
  documents: DocumentTabs;
  setDocuments: Dispatch<SetStateAction<DocumentTabs>>;
}) {
  const { t } = useI18n();
  const dirtyNotes = useRef(new Set<string>());
  const onDirty = useCallback((id: string, dirty: boolean) => {
    if (dirty) dirtyNotes.current.add(id);
    else dirtyNotes.current.delete(id);
  }, []);
  const revealTab = useCallback((button: HTMLButtonElement | null) => {
    button?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);
  function close(tab: DocumentTab) {
    if (
      tab.kind === "note" &&
      dirtyNotes.current.has(tab.noteId) &&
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
                <NoteEditor projectId={project.id} note={note} onDirty={onDirty} />
              ) : (
                <Empty>{t("Loading note…")}</Empty>
              )}
            </div>
          );
        }
        const workspace = project.workspaces.indexOf(tab.workspaceId);
        return selected && workspace >= 0 ? (
          <FilePreview
            key={id}
            projectId={project.id}
            directory={tab.workspaceId}
            file={{ ...tab.file, workspace }}
          />
        ) : null;
      })}
    </>
  );
}

function FileRow({
  file,
  name,
  directory,
  open,
}: {
  file: WorkspaceFile;
  name: string;
  directory?: string;
  open: (file: WorkspaceFile) => void;
}) {
  return (
    <button type="button" className="row file-row" title={file.path} onClick={() => open(file)}>
      {previewKind(file.mimeType) === "download" ? <File /> : <FileText />}
      <span className="min-w-0">
        <span className="block truncate">{name}</span>
        {directory && <span className="file-result-path truncate">{directory}</span>}
      </span>
    </button>
  );
}

function FileFolder({
  name,
  title,
  expanded,
  toggle,
  children,
}: {
  name: string;
  title: string;
  expanded: boolean;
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
      </button>
      {expanded && <div className="file-branches">{children}</div>}
    </>
  );
}

function FileBranches({
  nodes,
  expanded,
  toggle,
  open,
}: {
  nodes: FileTreeNode<WorkspaceFile>[];
  expanded: (path: string) => boolean;
  toggle: (path: string) => void;
  open: (file: WorkspaceFile) => void;
}) {
  return nodes.map((node) =>
    node.kind === "file" ? (
      <FileRow key={node.path} file={node.file} name={node.name} open={open} />
    ) : (
      <FileFolder
        key={node.path}
        name={node.name}
        title={node.path}
        expanded={expanded(node.path)}
        toggle={() => toggle(node.path)}
      >
        <FileBranches nodes={node.children} expanded={expanded} toggle={toggle} open={open} />
      </FileFolder>
    ),
  );
}

const FILE_LIMIT = 100;

function FileBrowser({
  project,
  hidden,
  open,
}: {
  project: ProjectSummary;
  hidden: boolean;
  open: (file: WorkspaceFile) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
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
            nodes: buildFileTree(files),
            limited: files.length === FILE_LIMIT,
          };
        }),
      );
    },
    [project.id, project.workspaces],
  );
  const trees = useQuery(loadTrees, project.updatedAt);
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
  const search = useQuery(loadSearch, project.updatedAt);
  const resultFiles =
    search.data?.query === needle && search.data.workspace === selectedIndex
      ? search.data.files
      : undefined;
  const visibleTrees = trees.data?.filter(
    ({ workspace }) => selectedIndex < 0 || workspace === selectedIndex,
  );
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
            {visibleTrees?.map(({ directory, nodes, limited }) => {
              const changed = (path: string) => toggled.has(JSON.stringify([directory, path]));
              return (
                <section key={directory} className="file-group">
                  <FileFolder
                    name={directoryName(directory)}
                    title={directory}
                    expanded={!changed("")}
                    toggle={() => toggle(directory, "")}
                  >
                    {!nodes.length && <Empty>{t("No files found.")}</Empty>}
                    <FileBranches
                      nodes={nodes}
                      expanded={changed}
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
