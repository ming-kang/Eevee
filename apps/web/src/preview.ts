import type { WorkspaceFile } from "@eevee/protocol";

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

export function workspaceUrl(projectId: string, file: Pick<WorkspaceFile, "workspace" | "path">) {
  return (
    "/api/projects/" +
    encodeURIComponent(projectId) +
    "/files/raw?" +
    new URLSearchParams({ workspace: String(file.workspace), relPath: file.path })
  );
}

function workspaceServeRoot(projectId: string, workspace: number) {
  return `/api/projects/${encodeURIComponent(projectId)}/files/serve/${workspace}/`;
}

export function workspaceServeUrl(
  projectId: string,
  file: Pick<WorkspaceFile, "workspace" | "path">,
) {
  return (
    workspaceServeRoot(projectId, file.workspace) +
    file.path.split("/").map(encodeURIComponent).join("/")
  );
}

export function workspaceImageUrl(
  projectId: string,
  file: Pick<WorkspaceFile, "workspace" | "path">,
  href: string,
) {
  if (!href || /^(?:[/#?]|[\w+.-]+:)|\\|%2f|%5c/i.test(href)) return undefined;
  const origin = "https://workspace.invalid";
  const url = new URL(href, origin + workspaceServeUrl(projectId, file));
  return url.origin === origin &&
    url.pathname.startsWith(workspaceServeRoot(projectId, file.workspace))
    ? url.pathname + url.search + url.hash
    : undefined;
}

export function parseTable(source: string, delimiter: "," | "\t", limit = 250): string[][] {
  const rows: string[][] = [];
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
      rows.push([...row, cell]);
      if (rows.length >= limit) return rows;
      row = [];
      cell = "";
      end = index + 1;
    } else {
      cell += char;
    }
  }
  if (end < source.length) rows.push([...row, cell]);
  return rows;
}
