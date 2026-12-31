import type { Context } from "@earendil-works/chord/context";
import {
  type EntryId,
  ROOT_CONVERSATION_ID,
  type ToolDiagnostic,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { DEFAULT_MAX_BYTES, truncateHead, utf8HeadClip } from "@eevee/agent";
import type { EeveeMessageRef, EeveeTicketRef, EeveeWorkerRef } from "@eevee/protocol";
import { originalInput } from "../history/projection.ts";
import { routerMessage } from "../history/read.ts";
import { eventBody } from "../history/records.ts";
import { visibleRouterInput } from "../history/visibility.ts";
import { sourcePage } from "../router-files.ts";
import { routerTicketViewInTx, workerReplyLink, workerSummaryInTx } from "../router-tickets.ts";
import { parseTicketPath, ticketPageHref, ticketPageLines } from "../ticket-page.ts";
import { workerResultInTx } from "../ticket-results.ts";
import { requireTicketInTx, requireWorkerInTx } from "../ticket-store.ts";
import { workerConversationId } from "../ticket-workers.ts";
import { reportBody, reportTask, workerMessageText } from "../worker-message-window.ts";
import type { OpenArgs, OpenDeps } from "./open.ts";

type RecordRef =
  EeveeMessageRef | EeveeWorkerRef | EeveeTicketRef | { kind: "input"; requestId: string };

export async function openRecord(
  ref: RecordRef,
  args: OpenArgs,
  { config, getIndex }: OpenDeps,
  api: ToolExecutionApi,
  context: Context,
) {
  const routerHint = (entryId: number) =>
    api.conversationId === ROOT_CONVERSATION_ID && config().toolPolicy?.router?.history !== false
      ? `Use history read with range=m-${entryId} for character pagination.`
      : undefined;
  if (ref.kind === "input") {
    const { requestId } = ref;
    if (!getIndex) throw new Error("Input unavailable.");
    return api.commit(async (tx) => {
      const item = await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId);
      const visible = await visibleRouterInput(tx, item);
      if (!visible) throw new Error("Input unavailable.");
      const { entryId, input } = visible;
      const text = `[eevee:m-${entryId}] ${eventBody(originalInput(input))}`;
      return sourcePage(tx, { entryId }, resourceLines(text, args, routerHint(entryId)));
    }, context);
  }
  if (ref.kind === "message" && ref.workerId === undefined) {
    if (!getIndex) throw new Error("History is unavailable.");
    const message = routerMessage(await getIndex(context), ref.entryId);
    const page = resourceLines(eventBody(message), args, routerHint(ref.entryId));
    return api.commit((tx) => sourcePage(tx, { entryId: ref.entryId }, page), context);
  }

  return api.commit(async (tx) => {
    if (ref.kind === "ticket") {
      const { basePath, query } = parseTicketPath(args.ref);
      if (
        (args.offset !== undefined && query.offset !== undefined) ||
        (args.limit !== undefined && query.limit !== undefined)
      )
        throw new Error("Specify a Ticket offset or limit only once.");
      const ticket = await requireTicketInTx(tx, ref.ticketId);
      const { revision } = ticket;
      if (query.revision !== undefined && query.revision !== revision)
        throw new Error(
          `Ticket ${ref.ticketId} is now revision ${revision}, not revision ${query.revision} from your earlier page. Do not splice pages across revisions; re-read the current content from ${ticketPageHref(basePath, revision, { offset: 1 })} or ${basePath}.`,
        );
      const page = ticketPageLines(await routerTicketViewInTx(tx, ticket), {
        basePath,
        revision,
        offset: query.offset ?? args.offset,
        limit: query.limit ?? args.limit,
        charOffset: query.charOffset,
      });
      return sourcePage(tx, { ticketId: ticket.id, revision }, page);
    }

    const { workerId } = ref;
    if (!workerId) throw new Error("Missing Worker ID.");
    const { worker, ticket } = await requireWorkerInTx(tx, workerId);
    if (ref.kind === "worker") {
      const { text } = await workerResultInTx(tx, worker);
      const summary = await workerSummaryInTx(tx, worker);
      const page = resourceLines(
        `${summary.text}\nLatest reply: ${workerReplyLink(worker) ?? "(none)"}${text ? `\n\n${text}` : ""}`,
        args,
      );
      return worker.reply ? sourcePage(tx, { entryId: worker.reply.entryId }, page) : page;
    }
    const entry = await tx.entry(ref.entryId as EntryId);
    const conversationId = workerConversationId(workerId);
    if (!entry || entry.conversationId !== conversationId)
      throw new Error(`Message ${args.ref} was not found in Worker ${workerId}'s conversation.`);
    const task = reportTask(entry);
    const text = task
      ? await reportBody(tx, { kind: "worker", workerId, ticketId: ticket.id }, task)
      : workerMessageText(entry);
    if (!text) throw new Error(`Message ${args.ref} is unavailable.`);
    const page = resourceLines(
      `Worker ${workerId} · m-${ref.entryId}\n\n${text}`,
      args,
      !task &&
        api.conversationId === conversationId &&
        config().toolPolicy?.worker?.history !== false
        ? `Use history read with from=${ref.entryId} to=${ref.entryId} for character pagination.`
        : undefined,
    );
    return sourcePage(tx, { entryId: entry.id }, page);
  }, context);
}

export function resourceLines(
  text: string,
  { ref, offset = 1, limit }: Pick<OpenArgs, "ref" | "offset" | "limit">,
  longLineHint = "Only its beginning is shown.",
) {
  const lines = text.split("\n");
  const start = Math.max(0, Math.trunc(offset) - 1);
  if (start >= lines.length) throw new Error(`Offset beyond end of text (${lines.length} lines).`);
  const selected = lines.slice(start, limit === undefined ? undefined : start + Math.max(0, limit));
  const page = truncateHead(selected.join("\n"));
  const diagnostics: ToolDiagnostic[] = [];
  let content = page.content;
  let next: { ref: string; offset: number } | undefined;
  let notice: string | undefined;
  if (page.outputLines === 0 && page.truncated) {
    content = utf8HeadClip(selected[0] ?? "", DEFAULT_MAX_BYTES);
    notice = `Line too long. ${longLineHint}`;
    diagnostics.push({ severity: "warn", code: "truncated", message: notice });
  } else if (start + selected.length < lines.length || page.truncated) {
    next = { ref, offset: start + (page.truncated ? page.outputLines : selected.length) + 1 };
    diagnostics.push({
      severity: "info",
      code: "truncated",
      message: `Continue with offset=${next.offset}.`,
    });
  }
  return {
    output: [{ type: "text" as const, text: content }],
    structuredOutput: {
      text: content,
      truncated: !!(next || notice),
      ...(next && { next }),
      ...(notice && { notice }),
    },
    diagnostics,
  };
}
