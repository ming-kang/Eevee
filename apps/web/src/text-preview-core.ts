import { knownFileType } from "@eevee/protocol";

export const SUMMARY_BYTES = 8 * 1024;
export const PREVIEW_BYTES = 512 * 1024;

const textType =
  /^(?:text\/.+|application\/(?:javascript|typescript|xml|yaml|jsonl?|x-(?:javascript|ndjson|yaml)|[\w.-]+\+(?:json|xml)))$/;

export function isTextLikeFile(mimeType: string | undefined, name: string) {
  const type = mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  const byName = knownFileType(name);
  if (byName && !textType.test(byName)) return false;
  return !type || type === "application/octet-stream" ? !!byName : textType.test(type);
}

export function firstPreviewLine(text: string, maxChars = 120) {
  const line: string[] = [];
  for (const char of text) {
    if (line.length >= maxChars) break;
    if (!/\s/u.test(char)) line.push(char);
    else if (line.length) {
      if (char === "\n" || char === "\r") break;
      if (line.at(-1) !== " ") line.push(" ");
    }
  }
  return line.join("").trimEnd();
}

export type TextPreview = { text: string; truncated: boolean };

export async function readTextPrefix(
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel">,
  limit: number,
  size?: number,
): Promise<TextPreview> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  let finished = false;
  try {
    while (bytes < limit) {
      const chunk = await reader.read();
      if (chunk.done) {
        finished = true;
        break;
      }
      const part = chunk.value.subarray(0, limit - bytes);
      bytes += part.byteLength;
      text += decoder.decode(part, { stream: true });
    }
  } finally {
    if (!finished) await reader.cancel().catch(() => {});
  }
  const truncated = size === undefined ? !finished : size > bytes;
  if (!truncated) text += decoder.decode();
  return { text, truncated };
}

export async function fetchTextPrefix(
  href: string,
  limit: number,
  signal: AbortSignal,
  size?: number,
): Promise<TextPreview> {
  const response = await fetch(href, { signal, headers: { Range: `bytes=0-${limit - 1}` } });
  if (!response.ok) throw new Error(response.statusText);
  if (!response.body) {
    const text = await response.text();
    return { text: text.slice(0, limit), truncated: (size ?? text.length) > limit };
  }
  return readTextPrefix(response.body.getReader(), limit, size);
}
