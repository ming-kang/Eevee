import type { Note, ProjectSummary, WorkspaceFile } from "@eevee/protocol";
import { ArrowLeft, Download, Eye, File, FileText, Folder, Pencil, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, useAction, useQuery } from "./api.ts";
import { Code, Markdown } from "./markdown.tsx";
import { languageFor, parseTable, previewKind, workspaceUrl } from "./preview.ts";
import { Empty, ErrorLine } from "./ui.tsx";

function NoteEditor({
  projectId,
  note,
  close,
}: {
  projectId: string;
  note: Note;
  close: () => void;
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
        <button
          type="button"
          className="icon"
          aria-label="Back to files"
          onClick={() => {
            if (!dirty || window.confirm("Discard unsaved changes?")) close();
          }}
        >
          <ArrowLeft />
        </button>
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

function FilePreview({
  projectId,
  file,
  close,
}: {
  projectId: string;
  file: WorkspaceFile;
  close: () => void;
}) {
  const url = workspaceUrl(projectId, file);
  const kind = previewKind(file.mimeType);
  const textKind = kind === "markdown" || kind === "table" || kind === "text";
  const tooLarge = textKind && file.size > MAX_PREVIEW_BYTES;
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!textKind || tooLarge) return "";
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error(`File is unavailable (${response.status}).`);
      if (Number(response.headers.get("Content-Length")) > MAX_PREVIEW_BYTES) {
        await response.body?.cancel();
        throw new Error("File is too large to preview.");
      }
      return response.text();
    },
    [textKind, tooLarge, url],
  );
  const result = useQuery(load);
  const [imageError, setImageError] = useState(false);
  return (
    <section className="pane" aria-label="File preview">
      <header className="panel-tools">
        <button type="button" className="icon" aria-label="Back to files" onClick={close}>
          <ArrowLeft />
        </button>
        <h2 className="truncate grow" title={file.label}>
          {file.name}
        </h2>
        <a className="icon" href={url} download={file.name} aria-label={`Download ${file.name}`}>
          <Download />
        </a>
      </header>
      <ErrorLine message={result.error || (imageError ? "Image is unavailable." : undefined)} />
      {kind === "download" && <Empty>No preview available.</Empty>}
      {tooLarge && <Empty>File is too large to preview.</Empty>}
      {kind === "pdf" && <iframe className="pdf-preview" title={file.name} src={url} />}
      {kind === "image" && (
        <div className="image-preview scroll">
          <img src={url} alt={file.name} onError={() => setImageError(true)} />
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
  note,
  closeNote,
}: {
  project: ProjectSummary;
  note?: Note;
  closeNote: () => void;
}) {
  const [query, setQuery] = useState("");
  const [file, setFile] = useState<WorkspaceFile>();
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
  if (note)
    return (
      <NoteEditor
        key={note.id}
        projectId={project.id}
        note={note}
        close={() => {
          setFile(undefined);
          closeNote();
        }}
      />
    );
  if (file)
    return (
      <FilePreview
        key={`${file.workspace}:${file.path}`}
        projectId={project.id}
        file={file}
        close={() => setFile(undefined)}
      />
    );
  return (
    <section className="pane" aria-label="Workspace files">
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
                <span className="truncate">
                  {directory.split(/[/\\]/).filter(Boolean).at(-1) ?? directory}
                </span>
              </h2>
              {matches.map((item) => (
                <button
                  className="row"
                  type="button"
                  key={item.path}
                  title={item.path}
                  onClick={() => setFile(item)}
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
