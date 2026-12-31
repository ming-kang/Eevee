import { parseEeveeRef } from "./eevee-links.ts";
import type { MessageAttachment } from "./schemas/router-input.ts";

const BINARY = "application/octet-stream";

const extensionTypes: Readonly<Record<string, string>> = {
  adoc: "text/plain",
  astro: "text/x-astro",
  bash: "text/x-sh",
  bat: "text/plain",
  c: "text/x-c",
  cc: "text/x-c++",
  cfg: "text/plain",
  cjs: "text/javascript",
  cmake: "text/plain",
  cmd: "text/plain",
  conf: "text/plain",
  cpp: "text/x-c++",
  cs: "text/x-csharp",
  css: "text/css",
  csv: "text/csv",
  cts: "text/typescript",
  dart: "text/x-dart",
  diff: "text/x-diff",
  example: "text/plain",
  ex: "text/x-elixir",
  exs: "text/x-elixir",
  gradle: "text/plain",
  go: "text/x-go",
  gql: "text/x-graphql",
  graphql: "text/x-graphql",
  h: "text/x-c",
  hcl: "text/plain",
  hpp: "text/x-c++",
  htm: "text/html",
  html: "text/html",
  ini: "text/plain",
  ipynb: "application/json",
  java: "text/x-java",
  jl: "text/plain",
  js: "text/javascript",
  json: "application/json",
  json5: "application/json",
  jsonc: "application/json",
  jsonl: "application/jsonl",
  jsx: "text/jsx",
  kt: "text/x-kotlin",
  kts: "text/x-kotlin",
  less: "text/css",
  local: "text/plain",
  lock: "text/plain",
  log: "text/plain",
  lua: "text/x-lua",
  map: "application/json",
  md: "text/markdown",
  mdx: "text/markdown",
  mjs: "text/javascript",
  mts: "text/typescript",
  ndjson: "application/x-ndjson",
  patch: "text/x-diff",
  php: "text/x-php",
  pl: "text/plain",
  prisma: "text/plain",
  properties: "text/plain",
  proto: "text/plain",
  ps1: "text/plain",
  psm1: "text/plain",
  py: "text/x-python",
  pyi: "text/x-python",
  r: "text/plain",
  rb: "text/x-ruby",
  rs: "text/x-rust",
  rst: "text/plain",
  sass: "text/css",
  scala: "text/x-scala",
  scss: "text/css",
  sh: "text/x-sh",
  sql: "text/x-sql",
  srt: "text/plain",
  svelte: "text/x-svelte",
  swift: "text/x-swift",
  tex: "text/plain",
  tf: "text/plain",
  toml: "text/x-toml",
  ts: "text/typescript",
  tsv: "text/tab-separated-values",
  tsx: "text/tsx",
  txt: "text/plain",
  vtt: "text/vtt",
  vue: "text/x-vue",
  webmanifest: "application/json",
  xml: "text/xml",
  yaml: "text/yaml",
  yml: "text/yaml",
  zig: "text/x-zig",
  zsh: "text/x-sh",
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
  aac: "audio/aac",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  oga: "audio/ogg",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  m4v: "video/mp4",
  mov: "video/quicktime",
  mp4: "video/mp4",
  ogv: "video/ogg",
  webm: "video/webm",
  pdf: "application/pdf",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "7z": "application/x-7z-compressed",
  gz: "application/gzip",
  rar: "application/vnd.rar",
  tar: "application/x-tar",
  zip: "application/zip",
  otf: "font/otf",
  ttf: "font/ttf",
  woff: "font/woff",
  woff2: "font/woff2",
  wasm: "application/wasm",
};

const defaultAppTypes = new Set(
  (
    "txt md log csv tsv json yaml yml toml " +
    "pdf doc docx xls xlsx ppt pptx odt ods odp epub " +
    "avif bmp gif ico jpeg jpg png tif tiff webp " +
    "aac flac m4a mp3 oga ogg opus wav m4v mov mp4 ogv webm"
  ).split(" "),
);

export function opensInDefaultApp(name: string): boolean {
  return defaultAppTypes.has(/[^.]\.([^.]+)$/.exec(name.toLowerCase())?.[1] ?? "");
}

export function knownFileType(name: string): string | undefined {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  const known = dot > 0 ? extensionTypes[lower.slice(dot + 1)] : undefined;
  return known ?? (/^\.env(?:$|\.)/.test(lower) ? "text/plain" : undefined);
}

export function mimeForFilename(name: string): string {
  return knownFileType(name) ?? (name.lastIndexOf(".") <= 0 ? "text/plain" : BINARY);
}

export function isProjectImage(src: string): boolean {
  const ref = parseEeveeRef(src);
  return ref?.kind === "file" && mimeForFilename(ref.path).startsWith("image/");
}

export function isImageAttachment(file: MessageAttachment): boolean {
  const path = file.kind === "asset" ? file.name : file.path;
  return (
    file.mimeType?.toLowerCase().startsWith("image/") || mimeForFilename(path).startsWith("image/")
  );
}
