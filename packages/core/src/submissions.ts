import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type EntryId,
  type Harness,
  InboxDoc,
  type InboxItem,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type Tx,
  UserEntry,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  extractContentText,
  type InputMode,
  type MessageAttachment,
  type RestoreRouterInputsResponse,
  type SendRouterMessageResponse,
} from "@eevee/protocol";
import { localCalendarDate } from "./date-anchor.ts";
import {
  DATE_ANCHOR_ENTRY_KIND,
  ProjectIndexDoc,
  ROUTER_RETRY_ENTRY_KIND,
  type RouterSubmissionReceipt,
  RouterSubmissionsDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { noteGenuiProblems } from "./genui-check.ts";
import { yieldRouterNotice } from "./notice.ts";
import { replacementEdits } from "./router-retry.ts";

export type SubmissionRequest = { requestId: string; fingerprint: string };
export type RouterDraft = { text: string; attachments?: MessageAttachment[] };
type SentPicture = { kind: "sent"; name?: string; mimeType: string; part: number };
export type StoredDraft = { text: string; attachments?: (MessageAttachment | SentPicture)[] };
export type RouterInput = UserInput | (() => Promise<UserInput>);
export type RouterSendOptions = {
  readonly original?: RouterDraft;
  readonly mode?: InputMode;
  readonly request?: SubmissionRequest;
  readonly replaces?: number;
};
export type MessageReceipt = SubmissionRequest & { createdAt: number };

export function replayRouterMessage(
  receipts: readonly RouterSubmissionReceipt[],
  request: SubmissionRequest,
): SendRouterMessageResponse | undefined {
  const receipt = findReceipt(receipts, request);
  if (!receipt) return;
  const { requestId, submissionId, mode } = receipt;
  return { ok: true, requestId, submissionId, mode, deduplicated: true };
}

async function anchorRouterDate(harness: Harness, root: Conversation, context: Context) {
  const { date, weekday, timeZone } = localCalendarDate();
  if ((await harness.snapshot(ProjectIndexDoc, context))?.routerInputDate === date) return;
  // Durable admits once per commit.
  await harness.commit(async (tx) => {
    const index = await tx.doc(ProjectIndexDoc);
    if (index.routerInputDate === date) return;
    const anchor = `[Date: ${date} ${weekday}, ${timeZone}]`;
    await root.admit(tx, {
      type: "write",
      entry: {
        kind: DATE_ANCHOR_ENTRY_KIND,
        model: [{ role: "user", content: anchor, timestamp: Date.now() }],
        data: { date, timeZone, ...(weekday === undefined ? {} : { weekday }) },
      },
    });
    index.routerInputDate = date;
  }, context);
}

export async function admitRouterMessage(
  harness: Harness,
  root: Conversation,
  content: UserInput,
  {
    request,
    original,
    mode = "steer",
    replaces,
    genui,
  }: RouterSendOptions & { readonly genui: boolean },
  context: Context,
): Promise<SendRouterMessageResponse> {
  if (mode === "steer" && replaces === undefined) await yieldRouterNotice(harness, context);
  await anchorRouterDate(harness, root, context);
  if (genui && replaces === undefined) await noteGenuiProblems(harness, root, context);
  const view = replaces === undefined ? undefined : await root.context(context);
  return harness.commit(async (tx): Promise<SendRouterMessageResponse> => {
    const submissions = await tx.doc(RouterSubmissionsDoc);
    const replay = request && replayRouterMessage(submissions.receipts, request);
    if (replay) return replay;
    const edits =
      view && replaces !== undefined ? await replacementEdits(tx, root, view, replaces) : [];
    const submissionId = await root.admit(tx, {
      type: "input",
      content,
      whenBusy: mode,
      ...(request && { requestId: request.requestId }),
    });
    if (edits.length) await tx.appendEntry(root.id, { kind: ROUTER_RETRY_ENTRY_KIND, edits });
    const draft =
      original && original.text !== content ? storedDraft(original, content) : undefined;
    await keepDrafts(tx, submissions, { sent: { id: submissionId, draft } });
    if (!request) return { ok: true };
    submissions.receipts = retainReceipts(submissions.receipts, {
      ...request,
      submissionId,
      mode,
      createdAt: Date.now(),
    });
    return { ok: true, requestId: request.requestId, submissionId, mode };
  }, context);
}

const imageParts = (content: UserInput) =>
  typeof content === "string"
    ? []
    : content.flatMap((item, part) => (item.type === "image" ? [{ ...item, part }] : []));

function storedDraft({ text, attachments }: RouterDraft, content: UserInput): StoredDraft {
  const images = imageParts(content);
  const stored = attachments?.map((attachment) => {
    if (attachment.kind !== "inline") return attachment;
    const { name, mimeType, data } = attachment;
    const part = images.find((image) => image.data === data)?.part;
    return part === undefined
      ? attachment
      : { kind: "sent" as const, ...(name !== undefined && { name }), mimeType, part };
  });
  return { text, ...(stored?.length && { attachments: stored }) };
}

function writtenMessage(content: UserInput, draft: StoredDraft | undefined): RouterDraft {
  const images = imageParts(content);
  const attachments = draft
    ? draft.attachments?.flatMap((attachment): MessageAttachment[] => {
        if (attachment.kind !== "sent") return [attachment];
        const { kind: _, part, ...picture } = attachment;
        const data = images.find((image) => image.part === part)?.data;
        return data === undefined ? [] : [{ kind: "inline", ...picture, data }];
      })
    : images.map(({ mimeType, data }) => ({ kind: "inline" as const, mimeType, data }));
  return {
    text: draft?.text ?? extractContentText(content),
    ...(attachments?.length && { attachments }),
  };
}

type DraftChange = {
  readonly sent?: { readonly id: SubmissionId; readonly draft?: StoredDraft };
  readonly withdrawn?: readonly number[];
};

async function keepDrafts(
  tx: Tx,
  submissions: { originals?: Record<string, StoredDraft> },
  { sent, withdrawn = [] }: DraftChange,
) {
  if (!sent?.draft && !submissions.originals) return;
  const drafts = new Map(
    Object.entries(submissions.originals ?? {}).map(([id, draft]) => [Number(id), draft]),
  );
  if (sent?.draft) drafts.set(sent.id, sent.draft);
  const { items } = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
  const queued = new Set<number>(items.map(({ id }) => id));
  const gone = new Set(withdrawn);
  const placed =
    sent && !queued.has(sent.id)
      ? sent.id
      : Math.max(...[...drafts.keys()].filter((id) => !queued.has(id) && !gone.has(id)));
  const kept = [...drafts].filter(([id]) => queued.has(id) || id === placed);
  if (kept.length) submissions.originals = Object.fromEntries(kept);
  else delete submissions.originals;
}

export async function readRouterMessage(
  harness: Harness,
  root: Conversation,
  entryId: number,
  context: Context,
): Promise<RouterDraft> {
  const id = entryId as EntryId;
  const { items } = await root.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
  const message = items[0]?.model?.[0];
  if (!UserEntry.is(items[0]) || message?.role !== "user")
    throw new ProjectError("message_not_editable", "This message can no longer be edited.");
  const { originals = {} } = (await harness.snapshot(RouterSubmissionsDoc, context)) ?? {};
  for (const [submissionId, draft] of Object.entries(originals)) {
    const submission = await harness.submission(Number(submissionId) as SubmissionId, context);
    const record = await submission?.status(context);
    if (record?.entry === entryId) return writtenMessage(message.content, draft);
  }
  return writtenMessage(message.content, undefined);
}

type QueuedInput = Exclude<InboxItem, { mode: "write" }>;

function isUserInput(item: InboxItem): item is QueuedInput {
  return item.mode !== "write" && (item.entry === undefined || item.entry.kind === UserEntry.kind);
}

export async function restoreRouterInputs(
  harness: Harness,
  root: Conversation,
  id: number | undefined,
  context: Context,
): Promise<RestoreRouterInputsResponse> {
  let inputs: QueuedInput[];
  if (id === undefined) {
    const { withdrawn } = await root.abort(context);
    inputs = withdrawn.filter((item) => item.conversationId === root.id && isUserInput(item));
  } else {
    const inbox = await harness.snapshot(InboxDoc, root.id, context);
    const input = inbox?.items.find((item) => item.id === id);
    if (!input || !isUserInput(input)) return { restored: [] };
    const result = await harness.abortSubmission(input.id, context, root.id);
    inputs = result === "aborted" ? [input] : [];
  }
  if (!inputs.length) return { restored: [] };

  const { originals } = (await harness.snapshot(RouterSubmissionsDoc, context)) ?? {};
  if (originals) {
    await harness.commit(async (tx) => {
      const doc = await tx.doc(RouterSubmissionsDoc);
      await keepDrafts(tx, doc, { withdrawn: inputs.map((input) => input.id) });
    }, context);
  }
  return {
    restored: inputs.map(({ id, content }) => ({
      id,
      ...writtenMessage(content, originals?.[id]),
    })),
  };
}

const LIMIT = 200;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function retainReceipts<T extends MessageReceipt>(
  previous: readonly T[] | undefined,
  next: T,
): T[] {
  const cutoff = next.createdAt - TTL_MS;
  const kept = previous?.filter((item) => item.createdAt >= cutoff) ?? [];
  kept.push(next);
  return kept.slice(-LIMIT);
}

export function findReceipt<T extends MessageReceipt>(
  receipts: readonly T[],
  request: SubmissionRequest,
): T | undefined {
  const receipt = receipts.find((item) => item.requestId === request.requestId);
  if (receipt && receipt.fingerprint !== request.fingerprint) {
    throw new ProjectError(
      "idempotency_mismatch",
      `Request ID ${receipt.requestId} was already used for a different message.`,
    );
  }
  return receipt;
}
