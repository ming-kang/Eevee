import { contentText } from "@earendil-works/pi-ai";
import {
  type EntryId,
  ROOT_CONVERSATION_ID,
  type ToolDiagnostic,
  wrapTool,
} from "@earendil-works/pi-durable";
import { createReadTool, type ReadToolInput } from "@earendil-works/pi-durable/tools";
import { DEFAULT_MAX_BYTES, truncateHead, utf8HeadClip } from "@eevee/agent";
import { type AgentRole, guidePath, parseEeveeRef, WorkerId } from "@eevee/protocol";
import { guideText } from "../guides.ts";
import { originalInput } from "../history/projection.ts";
import { routerMessage } from "../history/read.ts";
import { eventBody, type RouterHistoryAccess } from "../history/records.ts";
import { visibleRouterInput } from "../history/visibility.ts";
import { type VerifiedInputAsset, visibleInputAsset } from "../input-assets.ts";
import { routerTicketViewInTx, workerReplyLink, workerSummaryInTx } from "../router-tickets.ts";
import { parseTicketPath, ticketPageHref, ticketPageLines } from "../ticket-page.ts";
import { workerResultInTx } from "../ticket-results.ts";
import { requireTicketInTx, requireWorkerInTx, workerInTx } from "../ticket-store.ts";
import { workerConversationId } from "../ticket-workers.ts";
import { toolErrorResult } from "./tool-result.ts";

export type OpenInputAsset = (
  asset: VerifiedInputAsset,
) => Promise<{ path: string; workingCopy: boolean }>;

export function wrapUniversalRead(
  role: AgentRole,
  genui: () => boolean,
  getIndex?: RouterHistoryAccess,
  openAsset?: OpenInputAsset,
) {
  const links =
    role === "router"
      ? `Open a Ticket with live work (eevee:t-1), a Worker with its latest reply (eevee:w-2), or an exact message (eevee:w-2/m-4${getIndex ? ", eevee:m-3" : ""}).`
      : "Read your Ticket (eevee:t-1) and use history for your own earlier transcript. Other Workers' summaries, replies and messages cannot be read, even on your Ticket, including through scripts.";
  return wrapTool(createReadTool(), (files) => ({
    ...files,
    description: `${files.description} ${links}${openAsset ? " Read an imported file by its eevee:asset/… reference. Other binary formats return a temporary working copy for local tools." : ""}`,
    async execute(args, api, context) {
      try {
        if (args.path.startsWith("eevee:asset/")) {
          if (!openAsset || api.conversationId !== ROOT_CONVERSATION_ID)
            return toolErrorResult("Input asset unavailable.");
          const asset = await visibleInputAsset(
            api,
            args.path.slice("eevee:asset/".length),
            context,
          );
          const { path, workingCopy } = await openAsset(asset);
          if (workingCopy)
            return resourceLines(
              `Working copy: ${path}\n${asset.size} bytes. Changes do not affect the original. Read ${args.path} again if the copy expires.`,
              { path: args.path },
            );
          return await files.execute({ ...args, path }, api, context);
        }
        return await executeUniversalRead(args, api, context, files, genui, getIndex);
      } catch (error) {
        return toolErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  }));
}

type BaseRead = ReturnType<typeof createReadTool>;

export function parseReadRef(path: string) {
  const direct = parseEeveeRef(path);
  if (direct || !path.startsWith("eevee:")) return direct;
  const at = path.indexOf("?");
  if (at <= 0) return direct;
  const candidate = parseEeveeRef(path.slice(0, at));
  return candidate?.kind === "ticket" ? candidate : undefined;
}

async function executeUniversalRead(
  args: ReadToolInput,
  api: Parameters<BaseRead["execute"]>[1],
  context: Parameters<BaseRead["execute"]>[2],
  files: BaseRead,
  genui: () => boolean,
  getIndex?: RouterHistoryAccess,
) {
  const guide = guidePath(args.path);
  if (guide !== undefined) {
    if (api.conversationId !== ROOT_CONVERSATION_ID)
      throw new Error("Guides are only available to the Router.");
    if (!genui()) throw new Error("GenUI is turned off in Settings. Reply in Markdown.");
    return resourceLines(guideText(guide), args);
  }
  if (!args.path.startsWith("eevee:")) return files.execute(args, api, context);
  const requestId = /^eevee:input\/([A-Za-z0-9._:-]{1,128})$/.exec(args.path)?.[1];
  if (requestId) {
    if (!getIndex || api.conversationId !== ROOT_CONVERSATION_ID)
      throw new Error("Input unavailable.");
    const visible = await api.commit(async (tx) => {
      const item = await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId);
      return visibleRouterInput(tx, item);
    }, context);
    if (!visible) throw new Error("Input unavailable.");
    const { entryId, input } = visible;
    return resourceLines(
      `[eevee:m-${entryId}] ${eventBody(originalInput(input))}`,
      args,
      `Use history read with range=m-${entryId} for character pagination.`,
    );
  }
  const ref = parseReadRef(args.path);
  if (!ref) throw new Error(`Invalid Eevee link: ${args.path}.`);
  if (ref.kind === "file") return files.execute(args, api, context);
  const isRouter = api.conversationId === ROOT_CONVERSATION_ID;

  if (ref.kind === "message" && ref.workerId === undefined) {
    if (!isRouter)
      throw new Error("Root Router messages (eevee:m-N) can only be read by the Router.");
    if (!getIndex) throw new Error("History is unavailable.");
    const message = routerMessage(await getIndex(context), ref.entryId);
    return resourceLines(
      eventBody(message),
      args,
      `Use history read with range=m-${ref.entryId} for character pagination.`,
    );
  }

  return api.commit(async (tx) => {
    const caller = isRouter ? undefined : await workerInTx(tx, WorkerId.from(api.conversationId));
    if (!isRouter && !caller) throw new Error("This Worker is not bound to a Ticket.");

    if (ref.kind === "ticket") {
      if (caller && caller.ticket.id !== ref.ticketId)
        throw new Error(
          `Ticket ${ref.ticketId} belongs to another Ticket's context; you can only read your own Ticket ${caller.ticket.id}.`,
        );
      const { basePath, query } = parseTicketPath(args.path);
      const result = (content: string, revision: number) => {
        if (query.revision !== undefined && query.revision !== revision)
          throw new Error(
            `Ticket ${ref.ticketId} is now revision ${revision}, not revision ${query.revision} from your earlier page. Do not splice pages across revisions; re-read the current content from ${ticketPageHref(basePath, revision, { offset: 1 })} or ${basePath}.`,
          );
        return ticketPageLines(content, {
          basePath,
          revision,
          offset: query.offset ?? args.offset,
          limit: query.limit ?? args.limit,
          charOffset: query.charOffset,
        });
      };
      if (caller) return result(caller.ticket.content, caller.ticket.revision);
      const ticket = await requireTicketInTx(tx, ref.ticketId);
      return result(await routerTicketViewInTx(tx, ticket), ticket.revision);
    }

    if (ref.kind === "worker") {
      const owner = await requireWorkerInTx(tx, ref.workerId);
      if (caller && caller.worker.id !== owner.worker.id)
        throw new Error(
          owner.ticket.id === caller.ticket.id
            ? `Worker ${owner.worker.id} is another Worker on your Ticket; reading peer Workers is not allowed. Use history for your own transcript.`
            : `Worker ${owner.worker.id} belongs to another Ticket (${owner.ticket.id}); cross-Ticket and peer Worker reads are not allowed.`,
        );
      const { text } = await workerResultInTx(tx, owner.worker);
      if (isRouter) {
        const { text: summary } = await workerSummaryInTx(tx, owner.worker);
        return resourceLines(
          [
            summary,
            `Link: ${workerReplyLink(owner.worker) ?? "none"}`,
            text !== undefined ? `Latest reply:\n${text}` : "Latest reply: (none)",
          ].join("\n"),
          args,
        );
      }
      const link = workerReplyLink(owner.worker);
      const summary = [
        `Worker ${owner.worker.id} on ${owner.ticket.id} · ${owner.worker.title} (${owner.worker.closedAt !== undefined ? "closed" : "open"})`,
        owner.worker.failure &&
          `Failure: ${owner.worker.failure.reason}${owner.worker.failure.detail ? ` — ${owner.worker.failure.detail}` : ""}`,
        owner.worker.reply && `Latest reply link: ${link}`,
        text ?? "(no reply yet)",
      ]
        .filter(Boolean)
        .join("\n\n");
      return resourceLines(summary, args);
    }

    const targetWorkerId = ref.workerId as WorkerId;
    const owner = await requireWorkerInTx(tx, targetWorkerId);
    if (caller && caller.worker.id !== targetWorkerId)
      throw new Error(
        owner.ticket.id === caller.ticket.id
          ? `Workers cannot read another Worker's messages (${targetWorkerId}) on the same Ticket, even through links in the Ticket body. Use history for your own transcript.`
          : `Worker ${targetWorkerId} belongs to another Ticket (${owner.ticket.id}); cross-Ticket Worker message reads are not allowed.`,
      );
    const entry = await tx.entry(ref.entryId as EntryId);
    const conversationId = workerConversationId(targetWorkerId);
    if (!entry || entry.conversationId !== conversationId)
      throw new Error(
        `Message eevee:${targetWorkerId}/m-${ref.entryId} was not found in Worker ${targetWorkerId}'s conversation.`,
      );
    const text = (entry.model ?? [])
      .map((message) => contentText(message.content))
      .filter(Boolean)
      .join("\n");
    return resourceLines(
      `Worker ${targetWorkerId} · m-${ref.entryId}\n\n${text}`,
      args,
      caller?.worker.id === targetWorkerId
        ? `Use history read with from=${ref.entryId} to=${ref.entryId} for character pagination.`
        : undefined,
    );
  }, context);
}

export function resourceLines(
  text: string,
  { offset = 1, limit }: ReadToolInput,
  longLineHint = "Only its beginning is shown.",
) {
  const lines = text.split("\n");
  const start = Math.max(0, Math.trunc(offset) - 1);
  if (start >= lines.length) throw new Error(`Offset beyond end of text (${lines.length} lines).`);
  const selected = lines.slice(start, limit === undefined ? undefined : start + Math.max(0, limit));
  const page = truncateHead(selected.join("\n"));
  const diagnostics: ToolDiagnostic[] = [];
  let content = page.content;
  if (page.outputLines === 0 && page.truncated) {
    content = utf8HeadClip(selected[0] ?? "", DEFAULT_MAX_BYTES);
    diagnostics.push({
      severity: "warn",
      code: "truncated",
      message: `Line too long. ${longLineHint}`,
    });
  } else if (start + selected.length < lines.length || page.truncated) {
    diagnostics.push({
      severity: "info",
      code: "truncated",
      message: `Continue with offset=${start + Math.min(page.outputLines, selected.length) + 1}.`,
    });
  }
  return {
    output: [{ type: "text" as const, text: content }],
    structuredOutput: content,
    diagnostics,
  };
}
