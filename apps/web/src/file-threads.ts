import {
  type ConversationViewPayload,
  type FileExchange,
  formatEeveeRef,
  INPUT_ENTRY_KIND,
  inboxStateOf,
  liveStateOf,
  repliedEntry,
  routerInputData,
  selectQueuedInputs,
} from "@eevee/protocol";
import { pendingUserInputs } from "./composer-queue.ts";
import { resolveFileFocus } from "./document-quote.ts";
import type { Annotation } from "./quote.ts";

type ExchangeState = "queued" | "answering" | "settled";

type Exchange = {
  readonly text: string;
  readonly annotations?: readonly Annotation[];
  readonly entryId?: number;
  readonly state: ExchangeState;
};

type ThreadTurn = Omit<Exchange, "text" | "annotations"> & {
  readonly question: string;
};

export type FileThread = {
  readonly key: string;
  readonly root: Annotation;
  readonly turns: readonly ThreadTurn[];
};

export function mergeExchanges(
  recorded: readonly FileExchange[],
  view: ConversationViewPayload | undefined,
): Exchange[] {
  const busy = liveStateOf(view)?.run !== undefined;
  const queuedInputs = selectQueuedInputs(inboxStateOf(view));
  const seen = new Set<number>();
  const entries = view?.entries ?? [];
  const latest = busy
    ? entries.findLast(
        ({ kind }) => kind === INPUT_ENTRY_KIND || kind === "pi.user" || kind === "eevee.notice",
      )
    : undefined;
  const exchanges: Exchange[] = [];
  for (const entry of entries) {
    const input = routerInputData(entry);
    if (!input) continue;
    seen.add(entry.id);
    exchanges.push({
      entryId: entry.id,
      text: input.text,
      annotations: input.annotations,
      state: entry === latest ? "answering" : "settled",
    });
  }
  for (const { entryId, text, annotations } of recorded)
    if (!seen.has(entryId))
      exchanges.push({
        entryId,
        text,
        annotations,
        state: entryId === latest?.id ? "answering" : "settled",
      });
  exchanges.sort((a, b) => (a.entryId ?? 0) - (b.entryId ?? 0));
  for (const { text, annotations } of pendingUserInputs(queuedInputs))
    exchanges.push({ text, annotations, state: "queued" });
  return exchanges;
}

const passage = ({ source, excerpt }: Annotation) => JSON.stringify([source, excerpt]);

export function inFile(
  { source }: Annotation,
  file: { readonly path: string; readonly workspace: string },
): boolean {
  return (
    source?.kind === "file" && source.path === file.path && source.workspace === file.workspace
  );
}

export function groupThreads(
  exchanges: readonly Exchange[],
  file: { readonly path: string; readonly workspace: string },
): FileThread[] {
  const threads: (FileThread & { turns: ThreadTurn[] })[] = [];
  const byEntry = new Map<number, typeof threads>();
  for (const [index, { text, annotations = [], ...exchange }] of exchanges.entries()) {
    for (const [position, annotation] of annotations.entries()) {
      if (!inFile(annotation, file)) continue;
      const replied = repliedEntry(annotation.replyTo);
      const earlier = replied === undefined ? undefined : byEntry.get(replied);
      let thread =
        earlier?.find(({ root }) => passage(root) === passage(annotation)) ?? earlier?.[0];
      if (!thread) {
        const key = `${exchange.entryId ?? `queued:${index}`}:${position}`;
        thread = { key, root: annotation, turns: [] };
        threads.push(thread);
      }
      thread.turns.push({
        ...exchange,
        question: [annotation.feedback, text].filter(Boolean).join("\n\n"),
      });
      if (exchange.entryId !== undefined) {
        const origins = byEntry.get(exchange.entryId) ?? [];
        origins.push(thread);
        byEntry.set(exchange.entryId, origins);
      }
    }
  }
  return threads;
}

export function fileThreadsRevision(
  view: ConversationViewPayload | undefined,
  visit: number | undefined,
): string {
  const entries = view?.entries ?? [];
  const lastId = entries.at(-1)?.id ?? 0;
  return `${lastId}:${entries.length}:${visit ?? 0}`;
}

export function replyTarget({ turns }: FileThread): number | undefined {
  return turns.findLast(({ entryId }) => entryId !== undefined)?.entryId;
}

export function followUpItem(thread: FileThread): Annotation {
  const { source, excerpt } = thread.root;
  const target = replyTarget(thread);
  return {
    ...(source && { source }),
    ...(excerpt && { excerpt }),
    ...(target !== undefined && { replyTo: formatEeveeRef({ kind: "message", entryId: target }) }),
  };
}

export function passageLines(
  content: string,
  { source, excerpt }: Annotation,
): { start: number; end: number } | undefined {
  if (source?.kind !== "file" || !excerpt || source.revision) return;
  for (const range of [{ start: source.start, end: source.end }, {}]) {
    const found = resolveFileFocus(content, { ...range, excerpt });
    if (found.kind === "match") return { start: found.start, end: found.end };
  }
}
