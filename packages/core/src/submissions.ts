import type { Context } from "@earendil-works/chord/context";
import {
  type Conversation,
  type Harness,
  InboxDoc,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type Tx,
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
  type RouterSubmissionReceipt,
  RouterSubmissionsDoc,
} from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { yieldRouterNotice } from "./notice.ts";

export type SubmissionRequest = { requestId: string; fingerprint: string };
export type RouterDraft = { text: string; attachments?: MessageAttachment[] };
export type RouterInput = UserInput | (() => Promise<UserInput>);
export type RouterSendOptions = {
  readonly original?: RouterDraft;
  readonly mode?: InputMode;
  readonly request?: SubmissionRequest;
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
  // Pi admits once per transaction; the date must precede the input.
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
  { request, original, mode = "steer" }: RouterSendOptions,
  context: Context,
): Promise<SendRouterMessageResponse> {
  if (mode === "steer") await yieldRouterNotice(harness, context);
  await anchorRouterDate(harness, root, context);
  return harness.commit(async (tx): Promise<SendRouterMessageResponse> => {
    const submissions = await tx.doc(RouterSubmissionsDoc);
    const replay = request && replayRouterMessage(submissions.receipts, request);
    if (replay) return replay;
    const submissionId = await root.admit(tx, {
      type: "input",
      content,
      whenBusy: mode,
      ...(request && { requestId: request.requestId }),
    });
    const draft = original?.text === content ? undefined : original;
    await syncQueuedDrafts(tx, submissions, submissionId, draft);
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

async function syncQueuedDrafts(
  tx: Tx,
  submissions: { originals?: Record<string, RouterDraft> },
  id?: SubmissionId,
  original?: RouterDraft,
) {
  if (!original && !submissions.originals) return;
  const queued = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
  const remaining: Record<string, RouterDraft> = {};
  for (const item of queued.items) {
    const draft = item.id === id ? original : submissions.originals?.[item.id];
    if (draft) remaining[item.id] = draft;
  }
  if (Object.keys(remaining).length) submissions.originals = remaining;
  else delete submissions.originals;
}

function restoredInput(id: SubmissionId, content: UserInput, original: RouterDraft | undefined) {
  if (original) return { id, ...original };
  const images =
    typeof content === "string"
      ? []
      : content.flatMap((part) =>
          part.type === "image"
            ? [{ kind: "inline" as const, mimeType: part.mimeType, data: part.data }]
            : [],
        );
  return { id, text: extractContentText(content), ...(images.length && { attachments: images }) };
}

export async function restoreRouterInputs(
  harness: Harness,
  root: Conversation,
  id: number | undefined,
  context: Context,
): Promise<RestoreRouterInputsResponse> {
  const [inbox, submissions] = await Promise.all([
    harness.snapshot(InboxDoc, root.id, context),
    harness.snapshot(RouterSubmissionsDoc, context),
  ]);
  const originals = submissions?.originals;
  async function release() {
    if (!originals) return;
    await harness.commit(async (tx) => {
      const doc = await tx.doc(RouterSubmissionsDoc);
      await syncQueuedDrafts(tx, doc);
    }, context);
  }
  const inputs = (inbox?.items ?? []).flatMap((item) =>
    item.mode !== "write" && (item.entry === undefined || item.entry.kind === "pi.user")
      ? [restoredInput(item.id, item.content, originals?.[item.id])]
      : [],
  );
  if (id !== undefined) {
    const input = inputs.find((item) => item.id === id);
    const result = input && (await harness.abortSubmission(input.id, context, root.id));
    await release();
    return { restored: result === "aborted" && input ? [input] : [] };
  }
  await root.abort(context);
  await release();
  const records = await Promise.all(
    inputs.map(async (input) => ({
      input,
      record: await (await harness.submission(input.id, context))?.status(context),
    })),
  );
  return {
    restored: records.flatMap(({ input, record }) =>
      record?.type === "input" &&
      record.status === "unanswered" &&
      record.reason === "aborted" &&
      record.entry === undefined
        ? [input]
        : [],
    ),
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
