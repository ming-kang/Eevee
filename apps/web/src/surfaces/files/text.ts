import { MAX_PREVIEW_BYTES } from "@eevee/protocol";
import { requestRaw } from "../../lib/client.ts";
export const encodings = [
  "gb18030",
  "big5",
  "shift_jis",
  "euc-kr",
  "windows-1252",
  "utf-16le",
  "utf-16be",
] as const;
export type Encoding = (typeof encodings)[number];
export type TextDocument = { text: string; mtimeMs?: number; sha256?: string; encoding?: Encoding };
export const isMarkdown = (path: string, mime: string) =>
  mime === "text/markdown" || /\.(?:md|markdown|mdx|mdown|mkdn)$/i.test(path);
export const isImage = (mime: string) => mime.startsWith("image/");
export const hasSource = (mime: string) =>
  mime.startsWith("text/") ||
  mime === "image/svg+xml" ||
  /^(?:application\/(?:json|xml|x-ndjson|jsonl|javascript))$/.test(mime);
export const tooLarge = (text: string) =>
  text.length * 3 > MAX_PREVIEW_BYTES &&
  new TextEncoder().encode(text).byteLength > MAX_PREVIEW_BYTES;
export const pageBytes = 256 * 1024;
const overlap = 16 * 1024;
export function pageRange(part: number, size: number) {
  return `bytes=${Math.max(0, part * pageBytes - 1)}-${Math.min(size, (part + 1) * pageBytes + overlap) - 1}`;
}
function continuation(byte: number | undefined) {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}
export function slicePage(bytes: Uint8Array, part: number, size: number) {
  const lead = part ? 1 : 0;
  let from = 0;
  if (lead) {
    const newline = bytes.indexOf(10);
    if (newline >= 0 && newline <= overlap) from = newline + 1;
    else for (from = 1; continuation(bytes[from]); from++);
  }
  if ((part + 1) * pageBytes >= size) return bytes.subarray(from);
  const split = lead + pageBytes;
  const newline = bytes.indexOf(10, split - 1);
  let to = newline < 0 ? split : newline + 1;
  if (newline < 0) while (continuation(bytes[to])) to++;
  return bytes.subarray(from, to);
}
export function decode(bytes: Uint8Array, encoding?: Encoding): TextDocument | undefined {
  const bom =
    bytes[0] === 255 && bytes[1] === 254
      ? "utf-16le"
      : bytes[0] === 254 && bytes[1] === 255
        ? "utf-16be"
        : undefined;
  if (!encoding && !bom) {
    if (bytes.subarray(0, 8192).includes(0)) return;
    try {
      return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch {}
    if (bytes.some((byte) => byte < 9 || (byte > 13 && byte < 27))) return;
  }
  const name = encoding ?? bom ?? "gb18030";
  return { text: new TextDecoder(name).decode(bytes), encoding: name };
}
export async function readText(
  url: string,
  signal: AbortSignal,
  encoding?: Encoding,
  page?: { part: number; size: number },
) {
  const response = await requestRaw(url, {
    signal,
    cache: "no-store",
    headers: page
      ? { Range: pageRange(page.part, page.size) }
      : encoding
        ? undefined
        : { "X-File-Snapshot": "1" },
  });
  const header = response.headers.get("X-File-Mtime");
  const sha256 = response.headers.get("X-File-Sha256");
  const size = Number(response.headers.get("Content-Length"));
  if (size > MAX_PREVIEW_BYTES || (page && response.status !== 206)) {
    await response.body?.cancel();
    return;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_PREVIEW_BYTES) return;
  const document = decode(page ? slicePage(bytes, page.part, page.size) : bytes, encoding);
  return (
    document && {
      ...document,
      sha256: sha256 && /^[0-9a-f]{64}$/.test(sha256) ? sha256 : undefined,
      mtimeMs: header !== null && Number.isFinite(Number(header)) ? Number(header) : undefined,
    }
  );
}
