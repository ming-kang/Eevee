import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
  type Conversation,
  type Harness,
  InboxDoc,
  type InboxItem,
  ROOT_CONVERSATION_ID,
  type Tx,
  UserEntry,
  type UserInput,
} from "@earendil-works/pi-durable";
import {
  extractContentText,
  INPUT_ENTRY_KIND,
  type InputMode,
  type MessageAttachment,
  type RestoreRouterInputsResponse,
  type RouterDraft,
  type RouterInputData,
  routerInputData,
  type SendRouterMessageResponse,
} from "@eevee/protocol";
import { RouterReceiptDoc, RouterReturnsDoc } from "./docs.ts";
import { ProjectError } from "./errors.ts";
import { noteGenuiProblems } from "./genui-check.ts";
import { bindInputAssets } from "./input-assets.ts";
import { type FileTargets, fileHints, saveInputTargets } from "./router-files.ts";

export type SubmissionRequest = { requestId: string; fingerprint: string };
export type PreparedInput = { content: UserInput; files?: MessageAttachment[] };
export type RouterInput = UserInput | (() => Promise<UserInput | PreparedInput>);
export type RouterSendOptions = {
  readonly original?: RouterDraft;
  readonly mode?: InputMode;
  readonly request?: SubmissionRequest;
  readonly returnId?: number;
};

export async function replayRouterMessage(
  harness: Harness,
  request: SubmissionRequest,
  context: Context,
) {
  const saved = await harness.snapshot(RouterReceiptDoc, request.requestId, context);
  return harness.commit((tx) => checkReceipt(tx, request, saved === undefined), context);
}

async function checkReceipt(
  tx: Tx,
  { requestId, fingerprint }: SubmissionRequest,
  skipCreation = false,
): Promise<SendRouterMessageResponse | undefined> {
  const existing = await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId);
  if (!existing && skipCreation) return;
  const { receipt } = await tx.doc(RouterReceiptDoc, requestId, null);
  if (!existing && !receipt) return;
  if (!receipt || existing?.type !== "input" || receipt.submissionId !== existing.id) {
    throw new ProjectError("internal_error", `Inconsistent Router receipt for ${requestId}.`);
  }
  if (receipt.fingerprint !== fingerprint) {
    throw new ProjectError(
      "idempotency_mismatch",
      `Request ID ${requestId} was already used for a different message.`,
    );
  }
  return { ok: true, requestId, submissionId: existing.id, mode: receipt.mode, deduplicated: true };
}

export async function admitRouterMessage(
  harness: Harness,
  root: Conversation,
  { content, files }: PreparedInput,
  {
    request,
    original,
    returnId,
    mode = "steer",
    genui,
    targets,
  }: RouterSendOptions & { readonly genui: boolean; readonly targets?: FileTargets },
  context: Context,
): Promise<SendRouterMessageResponse> {
  if (genui) await noteGenuiProblems(harness, root, context);
  return harness.commit(async (tx): Promise<SendRouterMessageResponse> => {
    const replay = request && (await checkReceipt(tx, request));
    if (replay) return replay;
    if (returnId !== undefined) {
      if (!request || !original)
        throw new ProjectError("invalid_request", "A resend requires a request ID and draft.");
      if (!(await takeReturn(tx, returnId)))
        throw new ProjectError("revision_conflict", "Returned draft is no longer available.");
    }
    const identity = request ? { requestId: request.requestId } : {};
    const hints = fileHints(targets);
    const draft =
      original ?? (hints && typeof content === "string" ? { text: content } : undefined);
    const data: RouterInputData | undefined = draft && {
      ...draft,
      ...identity,
      ...(files && { files }),
    };
    const submissionId = await root.admit(tx, {
      type: "input",
      content: !hints
        ? content
        : typeof content === "string"
          ? content + hints
          : [...content, { type: "text", text: hints }],
      whenBusy: mode,
      ...identity,
      ...(data && { entry: { kind: INPUT_ENTRY_KIND, data } }),
    });
    await saveInputTargets(tx, submissionId, targets);
    if (original) {
      await bindInputAssets(tx, files ?? original.attachments ?? [], submissionId);
      const { items } = await tx.doc(InboxDoc, root.id);
      if (items.some((item) => item.id === submissionId)) {
        const { pending } = await tx.doc(RouterReturnsDoc);
        pending[submissionId] = { id: submissionId, ...identity, draft: original };
      }
    }
    if (!request) return { ok: true };
    const doc = await tx.doc(RouterReceiptDoc, request.requestId, null);
    doc.receipt = { fingerprint: request.fingerprint, submissionId, mode };
    return { ok: true, requestId: request.requestId, submissionId, mode };
  }, context);
}

async function returnedDraft(tx: Tx, id: number): Promise<RouterDraft | undefined> {
  const { pending } = await tx.doc(RouterReturnsDoc);
  const held = pending[id];
  if (!held) return;
  const record = await tx.submission(held.id);
  if (
    record?.type !== "input" ||
    record.conversationId !== ROOT_CONVERSATION_ID ||
    record.id !== id ||
    record.requestId !== held.requestId
  ) {
    throw new ProjectError("internal_error", `Inconsistent Router submission ${id}.`);
  }
  if (record.entry !== undefined) {
    const data = routerInputData(await tx.entry(record.entry));
    if (!data || data.requestId !== held.requestId) {
      throw new ProjectError("internal_error", `Inconsistent Router entry for submission ${id}.`);
    }
    delete pending[id];
    return;
  }
  if (record.status === "unanswered" && record.reason === "aborted") return held.draft;
}

async function takeReturn(tx: Tx, id: number): Promise<boolean> {
  if (!(await returnedDraft(tx, id))) return false;
  delete (await tx.doc(RouterReturnsDoc)).pending[id];
  return true;
}

export async function dismissRouterReturn(
  harness: Harness,
  id: number,
  context: Context,
): Promise<{ ok: true }> {
  await harness.commit((tx) => takeReturn(tx, id), context);
  return { ok: true };
}

export async function trackRouterReturns(
  harness: Harness,
  context: Context,
  onError?: (error: unknown) => void,
) {
  const saved = await harness.snapshot(RouterReturnsDoc, context);
  if (saved)
    await harness.commit(async (tx) => {
      for (const id of Object.keys(saved.pending)) await returnedDraft(tx, Number(id));
    }, context);
  harness.observeCommits({
    advance({ changes }) {
      const placed = changes.flatMap((change) =>
        change.type === "submission" &&
        change.value.conversationId === ROOT_CONVERSATION_ID &&
        change.value.type === "input" &&
        change.value.status === "placed"
          ? [change.value.id]
          : [],
      );
      if (!placed.length) return;
      void harness
        .commit(async (tx) => {
          for (const id of placed) await returnedDraft(tx, id);
        }, context)
        .catch((error) => {
          if (!context.abortSignal?.aborted) onError?.(error);
        });
    },
    end() {},
  });
}

export function listRouterReturns(
  harness: Harness,
  context: Context,
  ids?: readonly number[],
): Promise<RestoreRouterInputsResponse> {
  return harness.commit(async (tx) => {
    const targets = ids ?? Object.keys((await tx.doc(RouterReturnsDoc)).pending).map(Number);
    const restored: RestoreRouterInputsResponse["restored"] = [];
    for (const id of targets) {
      const draft = await returnedDraft(tx, id);
      if (draft) restored.push({ id, ...(copyJson(draft) as RouterDraft) });
    }
    return { restored };
  }, context);
}

type QueuedInput = Exclude<InboxItem, { mode: "write" }>;

function isUserInput(item: InboxItem): item is QueuedInput {
  return (
    item.mode !== "write" &&
    (item.entry === undefined ||
      item.entry.kind === UserEntry.kind ||
      item.entry.kind === INPUT_ENTRY_KIND)
  );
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
    if (
      input &&
      isUserInput(input) &&
      (await harness.abortSubmission(input.id, context, root.id)) === "aborted"
    )
      inputs = [input];
    else inputs = [];
  }
  if (id !== undefined && !inputs.length) return listRouterReturns(harness, context, [id]);
  const { restored } = await listRouterReturns(
    harness,
    context,
    inputs.map((input) => input.id),
  );
  const ready = new Map(restored.map((draft) => [draft.id, draft]));
  return {
    restored: inputs.flatMap((item) => {
      if (item.entry?.kind !== INPUT_ENTRY_KIND)
        return [{ id: item.id, text: extractContentText(item.content) }];
      const draft = ready.get(item.id);
      return draft ? [draft] : [];
    }),
  };
}
