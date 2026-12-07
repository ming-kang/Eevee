import type { Note, ProjectSummary, WorkspaceFile } from "@eevee/protocol";
import {
  Check,
  ChevronRight,
  Copy,
  Download,
  Eye,
  File,
  FileText,
  Folder,
  Pencil,
  RefreshCw,
  Search,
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
import {
  closeDocumentTab,
  type DocumentTab,
  type DocumentTabs,
  documentTabId,
  openDocumentTab,
} from "./document-tabs.ts";
import { Code, Markdown } from "./markdown.tsx";
import { languageFor, parseTable, previewKind, workspaceUrl } from "./preview.ts";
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
          className="note-title"
          aria-label="Note title"
          value={title}
          disabled={action.busy}
          onChange={(event) => setTitle(event.target.value)}
          required
        />
        <button
          type="button"
          className="icon"
          aria-label={preview ? "Edit Markdown" : "Preview Markdown"}
          title={preview ? "Edit Markdown" : "Preview Markdown"}
          aria-pressed={preview}
          onClick={() => setPreview(!preview)}
        >
          {preview ? <Pencil /> : <Eye />}
        </button>
        <button type="submit" className="primary" disabled={!dirty || action.busy || !title.trim()}>
          Save
        </button>
      </div>
      <ErrorLine message={action.error} />
      {preview ? (
        <div className="scroll document-prose">
          <Markdown source={content} />
        </div>
      ) : (
        <textarea
          className="note-editor"
          aria-label="Note Markdown"
          placeholder="Write a note…"
          value={content}
          disabled={action.busy}
          onChange={(event) => setContent(event.target.value)}
        />
      )}
    </form>
  );
}

function Table({ source, delimiter }: { source: string; delimiter: "," | "\t" }) {
  const rows = useMemo(() => parseTable(source, delimiter, 251), [source, delimiter]);
  const [headers, ...body] = rows;
  if (!headers) return <Empty>Empty table.</Empty>;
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
      {rows.length > 250 && <Empty>Showing the first 250 rows.</Empty>}
    </div>
  );
}

const MAX_PREVIEW_BYTES = 1024 * 1024;
const windowsDirectory = /^(?:[a-z]:|\\\\)/i;
const directoryName = (directory: string) =>
  directory
    .split(windowsDirectory.test(directory) ? /[/\\]/ : "/")
    .filter(Boolean)
    .at(-1) ?? directory;

function FilePreview({
  projectId,
  file,
  directory,
}: {
  projectId: string;
  file: WorkspaceFile;
  directory: string;
}) {
  const url = workspaceUrl(projectId, file);
  const separator = windowsDirectory.test(directory) ? "\\" : "/";
  const fullPath = `${directory.endsWith(separator) ? directory : directory + separator}${file.path.replaceAll("/", separator)}`;
  const kind = previewKind(file.mimeType);
  const textKind = kind === "markdown" || kind === "table" || kind === "text";
  const media = kind === "pdf" || kind === "image";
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
    <section className="pane" aria-label="File preview">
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
          aria-label="Refresh file"
          title="Refresh file"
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
          aria-label={copied ? "Path copied" : "Copy path"}
          title={copied ? "Path copied" : "Copy path"}
          disabled={copy.busy}
          onClick={() =>
            void copy.run(async () => {
              await navigator.clipboard.writeText(fullPath);
              setCopied(true);
            })
          }
        >
          {copied ? <Check /> : <Copy />}
        </button>
        <a
          className="icon"
          href={url}
          download={file.name}
          aria-label={`Download ${file.name}`}
          title="Download file"
        >
          <Download />
        </a>
      </header>
      <ErrorLine
        message={copy.error || result.error || (imageError ? "Image is unavailable." : undefined)}
      />
      {kind === "download" && <Empty>No preview available.</Empty>}
      {tooLarge && <Empty>File is too large to preview.</Empty>}
      {kind === "pdf" && (
        <iframe
          key={mediaUrl}
          className="pdf-preview"
          title={file.name}
          src={mediaUrl}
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
          <Empty>Loading…</Empty>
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
      !window.confirm("Discard unsaved changes?")
    )
      return;
    setDocuments((current) => closeDocumentTab(current, documentTabId(tab)));
  }
  return (
    <>
      <nav className="document-tabs" aria-label="Open documents">
        <button
          type="button"
          className="document-files"
          aria-pressed={documents.active === null}
          onClick={() => setDocuments((current) => ({ ...current, active: null }))}
        >
          <Folder /> Files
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
                  aria-label={`Close ${title}`}
                  title={`Close ${title}`}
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
                <Empty>Loading note…</Empty>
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

function FileBrowser({
  project,
  hidden,
  open,
}: {
  project: ProjectSummary;
  hidden: boolean;
  open: (file: WorkspaceFile) => void;
}) {
  const [query, setQuery] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(query.trim()), 150);
    return () => clearTimeout(timer);
  }, [query]);
  const load = useCallback(
    (signal: AbortSignal) =>
      api.listProjectFiles(project.id, {
        q: settledQuery,
        limit: 100,
        signal,
      }),
    [project.id, settledQuery],
  );
  const result = useQuery(load, project.updatedAt);
  const resultFiles = result.data?.files;
  return (
    <section className="pane" hidden={hidden} aria-label="Workspace files">
      <div className="panel-tools search">
        <Search />
        <input
          type="search"
          aria-label="Search workspace files"
          placeholder="Search files…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="scroll file-list">
        <ErrorLine message={result.error} />
        {!resultFiles && !result.error && <Empty>Loading…</Empty>}
        {resultFiles && !resultFiles.length && <Empty>No files found.</Empty>}
        {project.workspaces.map((directory, index) => {
          const matches = resultFiles?.filter((item) => item.workspace === index);
          if (!matches?.length) return null;
          return (
            <section key={directory} className="file-group">
              <h2 title={directory}>
                <Folder />
                <span className="truncate">{directoryName(directory)}</span>
              </h2>
              {matches.map((item) => (
                <button
                  className="row"
                  type="button"
                  key={item.path}
                  title={item.path}
                  onClick={() => open(item)}
                >
                  {previewKind(item.mimeType) === "download" ? <File /> : <FileText />}
                  <span className="truncate">{item.path}</span>
                </button>
              ))}
            </section>
          );
        })}
        {resultFiles?.length === 100 && <Empty>Showing 100 matches.</Empty>}
      </div>
    </section>
  );
}
