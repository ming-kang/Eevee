import {
  API_PREFIX,
  BLOB_ID_PATTERN,
  formatEeveeRef,
  ProjectId,
  parseFileLink,
  type WorkspaceFile,
} from "@eevee/protocol";
import { type PreviewRange, sourceSelection } from "./preview-focus.ts";

const extMime: Record<string, string> = {
  astro: "text/x-astro",
  c: "text/x-c",
  cc: "text/x-c++",
  cfg: "text/plain",
  cjs: "text/javascript",
  conf: "text/plain",
  cpp: "text/x-c++",
  cs: "text/x-csharp",
  css: "text/css",
  csv: "text/csv",
  cts: "text/typescript",
  tsv: "text/tab-separated-values",
  editorconfig: "text/plain",
  env: "text/plain",
  example: "text/plain",
  gitignore: "text/plain",
  go: "text/x-go",
  graphql: "text/x-graphql",
  h: "text/x-c",
  hpp: "text/x-c++",
  htm: "text/html",
  html: "text/html",
  ini: "text/plain",
  java: "text/x-java",
  js: "text/javascript",
  json: "application/json",
  jsonc: "application/json",
  jsonl: "application/jsonl",
  jsx: "text/jsx",
  kt: "text/x-kotlin",
  less: "text/css",
  local: "text/plain",
  lock: "text/plain",
  log: "text/plain",
  lua: "text/x-lua",
  md: "text/markdown",
  mdx: "text/markdown",
  mjs: "text/javascript",
  mts: "text/typescript",
  npmrc: "text/plain",
  php: "text/x-php",
  prisma: "text/plain",
  py: "text/x-python",
  rb: "text/x-ruby",
  rs: "text/x-rust",
  sass: "text/css",
  scss: "text/css",
  sh: "text/x-sh",
  sql: "text/x-sql",
  svelte: "text/x-svelte",
  swift: "text/x-swift",
  toml: "text/x-toml",
  ts: "text/typescript",
  tsx: "text/tsx",
  txt: "text/plain",
  vue: "text/x-vue",
  xml: "text/xml",
  yaml: "text/yaml",
  yml: "text/yaml",
  zig: "text/x-zig",
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  ico: "image/x-icon",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
  pdf: "application/pdf",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function mimeForFilename(name: string): string {
  const lower = name.toLowerCase();
  if (lower.startsWith(".env")) return "text/plain";
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return "text/plain";
  const ext = lower.slice(dot + 1);
  return extMime[ext] ?? (lower.startsWith(".") ? "text/plain" : "application/octet-stream");
}

export function previewKind(mime: string) {
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/html") return "html";
  if (mime.startsWith("image/")) return "image";
  if (mime === "text/markdown") return "markdown";
  if (mime === "text/csv" || mime === "text/tab-separated-values") return "table";
  if (
    mime === "application/vnd.ms-excel" ||
    mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  )
    return "spreadsheet";
  if (
    mime.startsWith("text/") ||
    ["application/json", "application/jsonl", "application/x-ndjson"].includes(mime)
  )
    return "text";
  return "download";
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

export function parseTable(source: string, delimiter: "," | "\t", limit = 250) {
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
      if (rows.length >= limit) return rows;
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

export function tablePreview(source: string, delimiter: "," | "\t", focus?: PreviewRange) {
  const rows = parseTable(source, delimiter, 251);
  const truncated = rows.length > 250;
  if (truncated) rows.pop();
  if (focus && focus.end > (rows.at(-1)?.end ?? 0)) {
    return { selection: sourceSelection(source, focus) };
  }
  return { rows, truncated };
}
