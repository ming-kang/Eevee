import type { Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type CommitObservation,
  type Conversation,
  type Cursor,
  type DocumentReader,
  defineDoc,
  defineDocFamily,
  type EntryId,
  type EntryRecord,
  type Harness,
  ROOT_CONVERSATION_ID,
  UserEntry,
} from "@earendil-works/pi-durable";
import {
  type Annotation,
  clipText,
  extractContentText,
  type ProjectId,
  routerInputData,
  splitAnnotations,
  TicketId,
  type TicketMention,
  type TicketMentionsQuery,
  type TicketMentionsResponse,
  type WorkerId,
} from "@eevee/protocol";
import { TicketIndexDoc } from "./docs.ts";
import { extractMarkdownRefs } from "./markdown-refs.ts";
import { durablePass, type SerialPass } from "./serial-pass.ts";
import { indexedTicketIds, readStoredTicket, workerForId } from "./ticket-store.ts";

const PAGE_SIZE = 200;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const EXCERPT_CHARS = 180;
const MAX_STORED_PER_TICKET = 2000;

function summarizeText(text: string): string {
  const plain = text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~#>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clipText(plain, EXCERPT_CHARS);
}

function userExcerpt(body: string, annotations: readonly Annotation[], ticketId: TicketId): string {
  return (
    summarizeText(body) ||
    summarizeText(
      annotations
        .filter(({ source }) => source && "ticketId" in source && source.ticketId === ticketId)
        .map((item) => item.feedback?.trim() || item.excerpt || "")
        .filter(Boolean)
        .join(" · "),
    )
  );
}

type StoredMention = {
  entryId: EntryId;
  index: number;
  role: "user" | "assistant";
  excerpt: string;
  at?: number;
};

type Root = Pick<Conversation, "entries">;
type WorkerTicketCache = Map<WorkerId, TicketId | undefined>;

const MentionCursor = defineDoc<{ through: number }>({
  kind: "eevee.ticket-mention-cursor",
  version: 1,
  scope: "session",
  initial: () => ({ through: 0 }),
  checkpointWhen: () => true,
});

const TicketLocations = defineDocFamily<{ locations: StoredMention[] }, null>({
  kind: "eevee.ticket-mentions",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ locations: [] }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

async function collectMentions(
  harness: DocumentReader,
  projectId: ProjectId,
  entry: EntryRecord,
  additions: Map<TicketId, StoredMention[]>,
  workerCache: WorkerTicketCache,
  context: Context,
): Promise<void> {
  const input = routerInputData(entry);
  const role = AssistantEntry.is(entry)
    ? "assistant"
    : input || UserEntry.is(entry)
      ? "user"
      : undefined;
  if (!role) return;
  for (const [index, message] of (entry.model ?? []).entries()) {
    if (message.role !== role) continue;
    if (
      message.role === "assistant" &&
      (message.stopReason === "error" || message.stopReason === "aborted")
    )
      continue;
    const text = input?.text ?? extractContentText(message.content);
    const { body, annotations } = input
      ? { body: text, annotations: input.annotations ?? [] }
      : role === "user"
        ? splitAnnotations(text)
        : { body: text, annotations: [] };
    if (!annotations.length && !body.includes("t-") && !body.includes("w-")) continue;
    const ids = new Set<TicketId>();
    for (const { source } of annotations) {
      if (source && "ticketId" in source && source.ticketId && TicketId.is(source.ticketId))
        ids.add(source.ticketId);
    }
    for (const ref of extractMarkdownRefs(body, message.role)) {
      if (ref.kind === "file" || ref.kind === "asset") continue;
      if (ref.projectId !== undefined && ref.projectId !== projectId) continue;
      if (ref.kind === "ticket") {
        ids.add(ref.ticketId);
        continue;
      }
      const workerId = ref.workerId;
      if (workerId === undefined) continue;
      if (!workerCache.has(workerId))
        workerCache.set(workerId, (await workerForId(harness, workerId, context))?.ticket.id);
      const ownerTicketId = workerCache.get(workerId);
      if (ownerTicketId) ids.add(ownerTicketId);
    }
    const at = typeof message.timestamp === "number" ? message.timestamp : undefined;
    for (const id of ids) {
      const locations = additions.get(id) ?? [];
      locations.push({
        entryId: entry.id,
        index,
        role: message.role,
        excerpt: message.role === "user" ? userExcerpt(body, annotations, id) : summarizeText(text),
        ...(at !== undefined ? { at } : {}),
      });
      additions.set(id, locations);
    }
  }
}

async function scanMentionsSince(
  harness: DocumentReader,
  root: Root,
  projectId: ProjectId,
  through: number,
  context: Context,
  onPage?: (additions: Map<TicketId, StoredMention[]>, last: number) => Promise<void>,
): Promise<void> {
  const workerCache: WorkerTicketCache = new Map();
  const query = { order: "ascending", minEntryId: (through + 1) as EntryId } as const;
  let cursor: Cursor | undefined;
  do {
    const page = await root.entries(query, PAGE_SIZE, cursor, context);
    const additions = new Map<TicketId, StoredMention[]>();
    for (const entry of page.items)
      await collectMentions(harness, projectId, entry, additions, workerCache, context);
    const last = page.items.at(-1)?.id ?? through;
    await onPage?.(additions, last);
    if (last === through && cursor !== undefined && !page.items.length) break;
    cursor = page.next;
  } while (cursor !== undefined);
}

async function indexPendingMentions(
  harness: Harness,
  root: Root,
  projectId: ProjectId,
  context: Context,
): Promise<void> {
  for (;;) {
    const through = (await harness.snapshot(MentionCursor, context))?.through ?? 0;
    let progressed = false;
    await scanMentionsSince(harness, root, projectId, through, context, async (additions, last) => {
      if (last <= through) return;
      await harness.commit(async (tx) => {
        const progress = await tx.doc(MentionCursor);
        if (last <= progress.through) return;
        if (additions.size) {
          const known = new Set(indexedTicketIds(await tx.doc(TicketIndexDoc)));
          for (const [id, locations] of additions) {
            if (!known.has(id)) continue;
            const doc = await tx.doc(TicketLocations, id, null);
            const present = new Set(doc.locations.map((item) => `${item.entryId}:${item.index}`));
            for (const location of locations) {
              const key = `${location.entryId}:${location.index}`;
              if (location.entryId > progress.through && !present.has(key)) {
                doc.locations.push(location);
                present.add(key);
              }
            }
            if (doc.locations.length > MAX_STORED_PER_TICKET)
              doc.locations.splice(0, doc.locations.length - MAX_STORED_PER_TICKET);
          }
        }
        progress.through = last;
        progressed = true;
      }, context);
    });
    if (!progressed) return;
  }
}

export class TicketMentionIndexSync {
  readonly #pass: SerialPass;
  readonly #observation: CommitObservation;

  constructor(
    harness: Harness,
    root: Root,
    projectId: ProjectId,
    options: { readonly context: Context; readonly onError?: (error: unknown) => void },
  ) {
    this.#pass = durablePass(
      () => indexPendingMentions(harness, root, projectId, options.context),
      {
        context: options.context,
        ...(options.onError ? { onError: options.onError } : {}),
        retry: { maxRetries: 3 },
      },
    );
    this.#observation = harness.observeCommits({
      advance: ({ changes }) => {
        const relevant = changes.some(
          (change) =>
            (change.type === "entry" && change.value.conversationId === ROOT_CONVERSATION_ID) ||
            (change.type === "document" && change.record.kind === TicketIndexDoc.definition.kind),
        );
        if (relevant) this.#pass.request();
      },
      end: () => {},
    });
    this.#pass.request();
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  close(): void {
    this.#observation.detach();
    this.#pass.close();
  }
}

export async function listTicketMentions(
  reader: DocumentReader,
  root: Root,
  projectId: ProjectId,
  id: TicketId,
  options: TicketMentionsQuery = {},
  context: Context,
): Promise<TicketMentionsResponse> {
  await readStoredTicket(reader, id, context);
  if (options.before !== undefined && options.before <= 1) return { mentions: [], more: false };
  const through = (await reader.snapshot(MentionCursor, context))?.through ?? 0;
  const stored = (await reader.snapshot(TicketLocations, id, context))?.locations ?? [];
  const delta = new Map<TicketId, StoredMention[]>();
  await scanMentionsSince(reader, root, projectId, through, context, async (additions) => {
    for (const location of additions.get(id) ?? []) {
      const list = delta.get(id) ?? [];
      list.push(location);
      delta.set(id, list);
    }
  });
  const merged = new Map<string, StoredMention>();
  for (const location of [...stored, ...(delta.get(id) ?? [])])
    merged.set(`${location.entryId}:${location.index}`, location);
  const locations = [...merged.values()].sort((a, b) => a.entryId - b.entryId || a.index - b.index);
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
  const mentions: TicketMention[] = [];
  let currentEntryId: EntryId | undefined;
  for (let i = locations.length - 1; i >= 0; i--) {
    const location = locations[i];
    if (!location || (options.before !== undefined && location.entryId >= options.before)) continue;
    if (location.entryId !== currentEntryId) {
      if (mentions.length >= limit)
        return { mentions, more: true, nextBefore: mentions.at(-1)?.entryId };
      currentEntryId = location.entryId;
    }
    mentions.push({
      entryId: location.entryId,
      conversationId: ROOT_CONVERSATION_ID,
      key: `${location.entryId}:${location.index}`,
      role: location.role,
      excerpt: location.excerpt,
      ...(location.at !== undefined ? { at: location.at } : {}),
    });
  }
  return { mentions, more: false };
}
