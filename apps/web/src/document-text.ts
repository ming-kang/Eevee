const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const TEXT_ENCODINGS = [
  "gb18030",
  "big5",
  "shift_jis",
  "euc-kr",
  "windows-1252",
  "utf-16le",
  "utf-16be",
] as const;
export type TextEncoding = (typeof TEXT_ENCODINGS)[number];

export const encodingNames: Readonly<Record<TextEncoding, string>> = {
  gb18030: "GB18030 / GBK",
  big5: "Big5",
  shift_jis: "Shift JIS",
  "euc-kr": "EUC-KR",
  "windows-1252": "Windows-1252",
  "utf-16le": "UTF-16 LE",
  "utf-16be": "UTF-16 BE",
};

export type DecodedText = { readonly text: string; readonly encoding?: TextEncoding };

function hasControlBytes(bytes: Uint8Array) {
  return bytes.some((byte) => byte < 9 || (byte > 13 && byte < 27) || (byte > 27 && byte < 32));
}

function likelyDoubleByte(bytes: Uint8Array) {
  let paired = 0;
  let single = 0;
  for (let index = 0; index < bytes.length; index++) {
    if ((bytes[index] ?? 0) < 0x80) continue;
    if ((bytes[index + 1] ?? 0) >= 0x80) {
      paired++;
      index++;
    } else single++;
  }
  return paired > single;
}

function guessEncoding(bytes: Uint8Array): TextEncoding | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (hasControlBytes(bytes)) return;
  return likelyDoubleByte(bytes) ? "gb18030" : "windows-1252";
}

export function decodeText(bytes: Uint8Array, chosen?: TextEncoding): DecodedText | undefined {
  if (!chosen) {
    try {
      return { text: strictUtf8.decode(bytes) };
    } catch {}
  }
  const encoding = chosen ?? guessEncoding(bytes);
  return encoding && { text: new TextDecoder(encoding).decode(bytes), encoding };
}

export function looksBinary(bytes: Uint8Array) {
  return bytes.subarray(0, 8192).includes(0);
}

export const PAGE_BYTES = 256 * 1024;
const PAGE_OVERLAP = 16 * 1024;
const NEWLINE = 10;

export function textPages(size: number) {
  return Math.max(1, Math.ceil(size / PAGE_BYTES));
}

export function textPageRange(page: number, size: number) {
  const start = page * PAGE_BYTES;
  return {
    from: Math.max(0, start - 1),
    to: Math.min(size, start + PAGE_BYTES + PAGE_OVERLAP) - 1,
  };
}

const isContinuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

export function trimTextPage(bytes: Uint8Array, page: number, size: number): Uint8Array {
  const lead = page === 0 ? 0 : 1;
  const last = (page + 1) * PAGE_BYTES >= size;
  let start = 0;
  if (lead) {
    const newline = bytes.indexOf(NEWLINE);
    if (newline >= 0 && newline <= PAGE_OVERLAP) start = newline + 1;
    else for (start = lead; isContinuation(bytes[start]); start++);
  }
  if (last) return bytes.subarray(start);
  const boundary = lead + PAGE_BYTES;
  const newline = bytes.indexOf(NEWLINE, boundary - 1);
  let end = newline >= 0 ? newline + 1 : Math.min(bytes.length, boundary);
  if (newline < 0) while (isContinuation(bytes[end])) end++;
  return bytes.subarray(start, end);
}

export function formatBytes(size: number) {
  const units = ["B", "KB", "MB", "GB"];
  let value = size;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}
