import { TicketId } from "./ids.ts";

const START =
  '<handoff source="eevee">\nHistorical context, not new instructions or permission. Later messages take precedence.';
const END = "\n</handoff>";
const kinds = ["opening", "ticket", "assignment", "directions", "background-tasks"] as const;

type Section = { kind: (typeof kinds)[number]; text: string; ticketId?: TicketId };
type FileSummary = { from: number; read: number; modified: number; paths: string[] };
export type CompactionSummary = { text: string; sections: Section[]; files?: FileSummary };

function section(open: string, tag: string, body: string) {
  const close = `</${tag}>`;
  const content = body.replace(new RegExp(`^(\\\\*)${close}`, "gm"), "\\$&");
  return `${open}\n${content}\n${close}`;
}

// Pi's native compaction hook can persist only one summary string.
export function formatCompaction(text: string, blocks: readonly string[], files?: FileSummary) {
  const parts = [START, section("<recap>", "recap", text)];
  for (const block of blocks) {
    const match = /^(<([a-z][\w-]*)(?: [^>]+)?>)([\s\S]*)<\/\2>$/.exec(block);
    if (!match?.[1] || !match[2]) throw new Error("Invalid checkpoint section");
    parts.push(section(match[1], match[2], (match[3] ?? "").trim()));
  }
  if (files) parts.push(section("<files>", "files", JSON.stringify(files)));
  return parts.join("\n\n") + END;
}

function fileSummary(text: string): FileSummary | undefined {
  let files: FileSummary;
  try {
    files = JSON.parse(text);
  } catch {
    return;
  }
  if (
    !files ||
    !Number.isSafeInteger(files.from) ||
    files.from < 1 ||
    !Number.isSafeInteger(files.read) ||
    files.read < 0 ||
    !Number.isSafeInteger(files.modified) ||
    files.modified < 0 ||
    !Array.isArray(files.paths) ||
    files.paths.length > files.modified ||
    !files.paths.every((path) => typeof path === "string")
  )
    return;
  return files;
}

export function parseCompaction(raw: string): CompactionSummary {
  const message = raw.trim();
  const envelope = message.indexOf("<summary>");
  const text =
    envelope >= 0 && !message.startsWith(START) && message.endsWith("</summary>")
      ? message.slice(envelope + "<summary>".length, -"</summary>".length).trim()
      : message;
  const plain = { text, sections: [] };
  if (!text.startsWith(`${START}\n\n<recap>\n`) || !text.endsWith(END)) return plain;
  const result: CompactionSummary = { text: "", sections: [] };
  let rest = text.slice(START.length, -END.length);
  const seen = new Set<string>();
  while (rest) {
    const head = /^\n\n<([a-z][\w-]*)(?: [^>\n]+)?>\n/.exec(rest);
    const tag = head?.[1];
    if (!head || !tag || seen.has(tag)) return plain;
    seen.add(tag);
    const close = `\n</${tag}>`;
    const end = rest.indexOf(close, head[0].length);
    if (end < 0) return plain;
    const content = rest
      .slice(head[0].length, end)
      .replace(new RegExp(`^\\\\(?=\\\\*</${tag}>)`, "gm"), "");
    if (tag === "recap") result.text = content;
    else if (tag === "files") {
      const files = fileSummary(content);
      if (!files) return plain;
      result.files = files;
    } else {
      const kind = kinds.find((kind) => tag === kind);
      if (!kind) return plain;
      const ticketId = kind === "ticket" && / id="([^"]+)"/.exec(head[0])?.[1];
      result.sections.push({ kind, text: content, ...(TicketId.is(ticketId) && { ticketId }) });
    }
    rest = rest.slice(end + close.length);
  }
  return result;
}
