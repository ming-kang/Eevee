import { type EntryId, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import {
  formatEeveeRef,
  type LinkOrigin,
  MAX_SERIAL,
  parseEeveeRef,
  WorkerId,
} from "@eevee/protocol";
import { NoticeEntry, RouterMessageEntry, TicketDoc } from "./docs.ts";
import { extractMarkdownRefs } from "./markdown-refs.ts";
import { workerInTx } from "./ticket-store.ts";
import type { WorkspacePath } from "./workspace-paths.ts";

export const PROJECT_BASE = "eevee:work/";

export function directoryRef(cwd: string): WorkspacePath | undefined {
  const ref = parseEeveeRef(cwd);
  if (
    ref?.kind !== "file" ||
    !ref.workspace ||
    ref.projectId ||
    ref.diff ||
    ref.start ||
    ref.heading
  )
    return;
  return { workspace: ref.workspace, path: ref.path };
}

async function sourceBase(tx: Tx, origin: LinkOrigin) {
  if ("ticketId" in origin) {
    const { ticket } = await tx.doc(TicketDoc, origin.ticketId, null);
    return ticket && origin.revision <= ticket.revision ? PROJECT_BASE : undefined;
  }
  let conversationId: number;
  if ("entryId" in origin) {
    const entry = await tx.entry(origin.entryId as EntryId);
    if (!entry) return;
    if (RouterMessageEntry.is(entry)) return PROJECT_BASE;
    if (NoticeEntry.is(entry) && entry.data?.type === "ticket_message")
      return (await workerInTx(tx, entry.data.workerId))?.worker.cwd;
    conversationId = entry.conversationId;
  } else conversationId = origin.conversationId;
  if (conversationId === ROOT_CONVERSATION_ID) return PROJECT_BASE;
  if (conversationId > MAX_SERIAL) return;
  return (await workerInTx(tx, WorkerId.from(conversationId)))?.worker.cwd;
}

function relativeTo(base: WorkspacePath, path: string): WorkspacePath {
  return { workspace: base.workspace, path: base.path ? `${base.path}/${path}` : path };
}

export async function fileTarget(tx: Tx, origin: LinkOrigin, path: string) {
  const cwd = await sourceBase(tx, origin);
  const base = cwd && directoryRef(cwd);
  return base ? relativeTo(base, path) : undefined;
}

export function fileHints(text: string, cwd: string) {
  if (cwd === PROJECT_BASE || (!text.includes("](") && !text.includes("]:"))) return "";
  const base = directoryRef(cwd);
  if (!base) return "";
  const links = new Set<string>();
  for (const ref of extractMarkdownRefs(text)) {
    if (ref.kind !== "file" || ref.workspace) continue;
    links.add(formatEeveeRef({ ...ref, ...relativeTo(base, ref.path) }));
    if (links.size > 8) break;
  }
  if (!links.size) return "";
  const targets = [...links].join("\n");
  return links.size <= 8 && Buffer.byteLength(targets) <= 800
    ? `\n\n[Relative file links from ${cwd}]\n${targets}`
    : `\n\n[Relative file links start at ${cwd}]`;
}

export async function sourceHints(tx: Tx, origin: LinkOrigin, text: string) {
  if (!text.includes("](") && !text.includes("]:")) return "";
  const cwd = await sourceBase(tx, origin);
  return cwd ? fileHints(text, cwd) : "";
}

export async function sourcePage<
  T extends { structuredOutput: { text: string }; output: { type: "text"; text: string }[] },
>(tx: Tx, origin: LinkOrigin, page: T) {
  const { text } = page.structuredOutput;
  const hints = await sourceHints(tx, origin, text);
  if (!hints) return page;
  const trailer = page.output[0]?.text.slice(text.length) ?? "";
  return {
    ...page,
    structuredOutput: { ...page.structuredOutput, links: hints.trim() },
    output: [{ type: "text" as const, text: text + hints + trailer }],
  };
}
