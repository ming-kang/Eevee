import {
  type ConversationViewPayload,
  extractContentText,
  type FileExchange,
  parseConversationView,
  repliedEntry,
} from "@eevee/protocol";
import { pendingUserInputs } from "./composer-queue.ts";
import { resolveFileFocus } from "./document-quote.ts";
import { type Annotation, splitAnnotations } from "./quote.ts";
import { retriedEntries } from "./transcript.ts";

export type PendingAsk = {
  readonly requestId: string;
  readonly text: string;
  readonly after: number;
  readonly failed?: true;
};

type ThreadReply = { readonly key: string; readonly text: string; readonly streaming?: true };

type ExchangeState = "sending" | "failed" | "queued" | "answering" | "settled";

type Exchange = {
  readonly text: string;
  readonly entryId?: number;
  readonly requestId?: string;
  readonly replies: readonly ThreadReply[];
  readonly state: ExchangeState;
};

export type ThreadTurn = Omit<Exchange, "text"> & {
  readonly key: string;
  readonly question: string;
};

export type FileThread = {
  readonly key: string;
  readonly root: Annotation;
  readonly turns: readonly ThreadTurn[];
};

function liveExchanges(view: ConversationViewPayload): Exchange[] {
  const { live } = parseConversationView(view);
  const retried = retriedEntries([view]);
  const exchanges: (Exchange & { replies: ThreadReply[] })[] = [];
  let open: (typeof exchanges)[number] | undefined;
  for (const { id, kind, model } of view.entries) {
    const text = () => (model ?? []).map(({ content }) => extractContentText(content)).join("\n");
    if (kind === "pi.user" && retried.has(id)) open = undefined;
    else if (kind === "pi.user") {
      open = { entryId: id, text: text(), replies: [], state: "settled" };
      exchanges.push(open);
    } else if (kind === "eevee.notice") open = undefined;
    else if (kind === "pi.assistant" && open && !retried.has(id) && text().trim())
      open.replies.push({ key: String(id), text: text() });
  }
  if (!open || !live.busy) return exchanges;
  const partial = live.partialText.trim()
    ? [{ key: "live", text: live.partialText, streaming: true } as const]
    : [];
  return exchanges.map((exchange) =>
    exchange === open
      ? { ...exchange, state: "answering", replies: [...exchange.replies, ...partial] }
      : exchange,
  );
}

function settledExchange({ entryId, text, replies }: FileExchange): Exchange {
  return {
    entryId,
    text,
    replies: replies.map((reply) => ({ key: String(reply.entryId), text: reply.text })),
    state: "settled",
  };
}

const queuedTexts = (view: ConversationViewPayload | undefined) =>
  pendingUserInputs(parseConversationView(view).queuedInputs).map(({ text }) => text);

export function hasArrived(ask: PendingAsk, view: ConversationViewPayload | undefined): boolean {
  if (!view || ask.failed) return false;
  return (
    queuedTexts(view).includes(ask.text) ||
    view.entries.some(
      ({ id, kind, model }) =>
        id > ask.after &&
        kind === "pi.user" &&
        model?.some(({ content }) => extractContentText(content) === ask.text),
    )
  );
}

export function mergeExchanges(
  recorded: readonly FileExchange[],
  view: ConversationViewPayload | undefined,
  asks: readonly PendingAsk[],
): Exchange[] {
  const live = view ? liveExchanges(view) : [];
  const shown = new Set(live.map(({ entryId }) => entryId));
  for (const id of retriedEntries(view ? [view] : [])) shown.add(id);
  return [...recorded.filter(({ entryId }) => !shown.has(entryId)).map(settledExchange), ...live]
    .sort((a, b) => (a.entryId ?? 0) - (b.entryId ?? 0))
    .concat(
      queuedTexts(view).map((text) => ({ text, replies: [], state: "queued" })),
      asks
        .filter((ask) => !hasArrived(ask, view))
        .map(({ text, requestId, failed }) => ({
          text,
          requestId,
          replies: [],
          state: failed ? "failed" : "sending",
        })),
    );
}

const passage = ({ source, excerpt }: Annotation) => JSON.stringify([source, excerpt]);

export function threadKey(threads: readonly FileThread[], root: Annotation): string {
  const base = JSON.stringify([root.source, root.excerpt, root.feedback]);
  const count = threads.filter(({ root: { source, excerpt, feedback } }) => {
    return JSON.stringify([source, excerpt, feedback]) === base;
  }).length;
  return `${base}#${count}`;
}

export function inFile(
  { source }: Annotation,
  file: { readonly path: string; readonly workspace: string },
): boolean {
  return (
    source?.kind === "file" &&
    source.path === file.path &&
    (!source.workspace || source.workspace === file.workspace)
  );
}

export function groupThreads(
  exchanges: readonly Exchange[],
  file: { readonly path: string; readonly workspace: string },
): FileThread[] {
  const threads: (FileThread & { turns: ThreadTurn[] })[] = [];
  for (const { text, ...exchange } of exchanges) {
    const { annotations, body } = splitAnnotations(text);
    for (const annotation of annotations) {
      if (!inFile(annotation, file)) continue;
      const replied = repliedEntry(annotation.replyTo);
      const earlier =
        replied === undefined
          ? []
          : threads.filter(({ turns }) => turns.some(({ entryId }) => entryId === replied));
      let thread = earlier.find(({ root }) => passage(root) === passage(annotation)) ?? earlier[0];
      if (!thread) {
        thread = { key: threadKey(threads, annotation), root: annotation, turns: [] };
        threads.push(thread);
      }
      thread.turns.push({
        ...exchange,
        key: `${thread.key}/${thread.turns.length}`,
        question: [annotation.feedback, body].filter(Boolean).join("\n\n"),
      });
    }
  }
  return threads;
}

export function replyTarget({ turns }: FileThread): number | undefined {
  return turns.findLast(({ entryId }) => entryId !== undefined)?.entryId;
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
