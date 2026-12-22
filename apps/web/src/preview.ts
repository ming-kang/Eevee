import {
  API_PREFIX,
  BLOB_ID_PATTERN,
  formatEeveeRef,
  ProjectId,
  parseFileLink,
  type WorkspaceFile,
} from "@eevee/protocol";
import { type PreviewRange, sourceSelection } from "./preview-focus.ts";

export function previewKind(mime: string) {
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/html") return "html";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime === "text/markdown") return "markdown";
  if (mime === "text/csv" || mime === "text/tab-separated-values") return "table";
  if (
    mime === "application/vnd.ms-excel" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  )
    return "spreadsheet";
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    return "word";
  if (
    mime.startsWith("text/") ||
    ["application/json", "application/jsonl", "application/x-ndjson"].includes(mime)
  )
    return "text";
  return mime === "application/octet-stream" ? "unknown" : "download";
}

export const htmlPreviewAttributes = {
  sandbox: "allow-scripts allow-forms allow-modals allow-downloads",
  referrerPolicy: "no-referrer",
} as const;

const languages: Record<string, string> = {
  htm: "xml",
  html: "xml",
  mjs: "javascript",
  mts: "typescript",
  cjs: "javascript",
  cts: "typescript",
  tsx: "typescript",
  jsx: "javascript",
  jsonl: "json",
  sh: "bash",
};

export function languageFor(name: string) {
  const extension = name.split(".").at(-1)?.toLowerCase() ?? "";
  return languages[extension] ?? extension;
}

const blobId = new RegExp(BLOB_ID_PATTERN);
export function isConversationBlobUrl(url: string) {
  const prefix = `${API_PREFIX}/projects/`;
  if (!url.startsWith(prefix)) return false;
  const [projectId, resource, id, extra] = url.slice(prefix.length).split("/");
  return (
    ProjectId.is(projectId) &&
    resource === "blobs" &&
    id !== undefined &&
    blobId.test(id) &&
    extra === undefined
  );
}

export function isPlaceholderImageUrl(href: string) {
  const resource = (href.split("#", 1)[0] ?? "").replace(/%2e/gi, ".");
  return /\.{3}|…|%e2%80%a6/i.test(resource);
}

export function workspaceUrl(
  projectId: ProjectId,
  file: Pick<WorkspaceFile, "workspace" | "path">,
) {
  return (
    `${API_PREFIX}/projects/` +
    encodeURIComponent(projectId) +
    "/files/raw?" +
    new URLSearchParams({ workspace: String(file.workspace), relPath: file.path })
  );
}

function workspaceServeRoot(projectId: ProjectId, workspace: number) {
  return `${API_PREFIX}/projects/${encodeURIComponent(projectId)}/files/serve/${workspace}/`;
}

export function workspaceServeUrl(
  projectId: ProjectId,
  file: Pick<WorkspaceFile, "workspace" | "path">,
) {
  return (
    workspaceServeRoot(projectId, file.workspace) +
    file.path.split("/").map(encodeURIComponent).join("/")
  );
}

export function workspaceImageUrl(
  projectId: ProjectId,
  file: Pick<WorkspaceFile, "workspace" | "path">,
  href: string,
) {
  if (!href || isPlaceholderImageUrl(href) || /^(?:[/#?]|[\w+.-]+:)|\\|%2f|%5c/i.test(href))
    return undefined;
  const origin = "https://workspace.invalid";
  const url = new URL(href, origin + workspaceServeUrl(projectId, file));
  return url.origin === origin &&
    url.pathname.startsWith(workspaceServeRoot(projectId, file.workspace))
    ? url.pathname + url.search + url.hash
    : undefined;
}

export function workspaceLink(
  { workspace, path }: Pick<WorkspaceFile, "workspace" | "path">,
  href: string,
) {
  const ref = parseFileLink(href, path);
  return ref && formatEeveeRef({ ...ref, workspace: String(workspace) });
}

export function parseTable(source: string, delimiter: "," | "\t") {
  const rows: { cells: string[]; start: number; end: number }[] = [];
  let start = 1;
  let line = 1;
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let end = 0;
  for (let index = source.charCodeAt(0) === 0xfeff ? 1 : 0; index < source.length; index++) {
    const char = source[index];
    if (char === '"' && quoted && source[index + 1] === '"') {
      cell += '"';
      index++;
    } else if (char === '"' && (quoted || cell === "")) {
      quoted = !quoted;
    } else if (!quoted && char === delimiter) {
      row.push(cell);
      cell = "";
    } else if (!quoted && (char === "\n" || char === "\r")) {
      if (char === "\r" && source[index + 1] === "\n") index++;
      rows.push({ cells: [...row, cell], start, end: line });
      start = ++line;
      row = [];
      cell = "";
      end = index + 1;
    } else {
      if (char === "\n" || (char === "\r" && source[index + 1] !== "\n")) line++;
      cell += char;
    }
  }
  if (end < source.length) rows.push({ cells: [...row, cell], start, end: line });
  return rows;
}

export const TABLE_ROWS = 251;
const FOCUSED_TABLE_ROWS = 5_000;

export function tablePreview(
  source: string,
  delimiter: "," | "\t",
  { limit = TABLE_ROWS, focus }: { limit?: number; focus?: PreviewRange } = {},
) {
  const rows = parseTable(source, delimiter);
  const total = rows.length;
  const reach = focus ? rows.findIndex(({ end }) => end >= focus.end) + 1 : 0;
  if (focus && (reach === 0 || reach > FOCUSED_TABLE_ROWS))
    return { selection: sourceSelection(source, focus) };
  return { rows: rows.slice(0, Math.max(limit, reach)), total };
}

type Picture = { readonly name: string; readonly src?: string };

export function pictureIndex(pictures: readonly Picture[], opened: Picture): number {
  const same = pictures.indexOf(opened);
  if (same >= 0) return same;
  return pictures.findIndex(({ name, src }) => src === opened.src && name === opened.name);
}
