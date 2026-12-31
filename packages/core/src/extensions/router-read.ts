import type { Context } from "@earendil-works/chord/context";
import { contentText } from "@earendil-works/pi-ai";
import {
  type EntryId,
  ROOT_CONVERSATION_ID,
  type ToolDiagnostic,
  type ToolExecutionApi,
  wrapTool,
} from "@earendil-works/pi-durable";
import type { BinaryReader } from "@earendil-works/pi-durable/env";
import { createReadTool, type ReadToolInput } from "@earendil-works/pi-durable/tools";
import {
  DEFAULT_MAX_BYTES,
  errorCode,
  exactFileEnv,
  readPreview,
  truncateHead,
  utf8HeadClip,
} from "@eevee/agent";
import { guidePath, parseEeveeRef, type WorkerId } from "@eevee/protocol";
import { ProjectIndexDoc } from "../docs.ts";
import { guideText } from "../guides.ts";
import { originalInput } from "../history/projection.ts";
import { routerMessage } from "../history/read.ts";
import { eventBody, type RouterHistoryAccess } from "../history/records.ts";
import { visibleRouterInput } from "../history/visibility.ts";
import { type VerifiedInputAsset, visibleInputAsset } from "../input-assets.ts";
import type { ProjectConfig } from "../project-config.ts";
import { sourcePage } from "../router-files.ts";
import { routerTicketViewInTx, workerReplyLink, workerSummaryInTx } from "../router-tickets.ts";
import { parseTicketPath, ticketPageHref, ticketPageLines } from "../ticket-page.ts";
import { workerResultInTx } from "../ticket-results.ts";
import { requireTicketInTx, requireWorkerInTx } from "../ticket-store.ts";
import { workerConversationId } from "../ticket-workers.ts";
import { reportBody, reportTask } from "../worker-message-window.ts";
import { toolErrorResult } from "./tool-result.ts";
import { locateToolPath } from "./workspace-tools.ts";

export type OpenInputAsset = (
  asset: VerifiedInputAsset,
  intent: "read" | "local_path",
  context: Context,
) => Promise<
  | { kind: "preview"; reader: BinaryReader }
  | { kind: "binary" }
  | { kind: "workingCopy"; path: string }
>;

export const assetPrefix = "eevee:asset/";

function assetError(error: unknown, path: string, context: Context): Error {
  const code = errorCode(error);
  if (
    context.abortSignal?.aborted ||
    code === "aborted" ||
    code === "ABORT_ERR" ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return new Error("Attachment operation cancelled.");
  }
  switch (code) {
    case "file_not_found":
    case "not_found":
      return new Error(
        `Asset original unavailable: ${path}. Check the attachment or import it again.`,
      );
    case "ENOSPC":
    case "EDQUOT":
      return new Error("Not enough disk space for the working copy. Free space and retry.");
    case "permission_denied":
    case "EACCES":
    case "EPERM":
      return new Error("Attachment storage access denied. Check permissions and retry.");
    default:
      return new Error(`Cannot access ${path}. Check attachment and temporary storage and retry.`);
  }
}

export async function openToolAsset(
  openAsset: OpenInputAsset | undefined,
  intent: "read" | "local_path",
  path: string,
  api: ToolExecutionApi,
  context: Context,
) {
  if (!openAsset) throw new Error("Input asset unavailable.");
  const asset = await visibleInputAsset(api, path.slice(assetPrefix.length), context);
  try {
    return { asset, opened: await openAsset(asset, intent, context) };
  } catch (error) {
    throw assetError(error, path, context);
  }
}

export type ReadDeps = {
  readonly config: () => ProjectConfig;
  readonly getIndex?: RouterHistoryAccess;
  readonly openAsset?: OpenInputAsset;
};

export function wrapUniversalRead(deps: ReadDeps) {
  const { getIndex, openAsset } = deps;
  const links = [
    "Open a project Ticket with live work (eevee:t-1), a Worker with its latest reply (eevee:w-2), or an exact Worker message (eevee:w-2/m-4).",
    getIndex &&
      "Read an exact Router message (eevee:m-3) or original input (eevee:input/<requestId>).",
    openAsset &&
      "Preview text or images from an imported file by its read-only eevee:asset/… reference.",
    "Workspace links (eevee:file/src/main.ts#L2-L5) select lines unless offset or limit is supplied, which pages the whole file instead.",
  ]
    .filter(Boolean)
    .join(" ");
  return wrapTool(createReadTool(), (files) => ({
    ...files,
    description: `${files.description} ${links}`,
    async execute(args, api, context) {
      try {
        if (args.path.startsWith(assetPrefix)) {
          const { asset, opened } = await openToolAsset(openAsset, "read", args.path, api, context);
          if (opened.kind === "binary") {
            const local = (await api.agent(context)).tools.some(
              (tool) => tool.name === "local_path",
            );
            const hint = local ? ` Use local_path with ${args.path} for a working copy.` : "";
            return resourceLines(
              `${asset.name} (${asset.mimeType}, ${asset.size} bytes) cannot be previewed.${hint}`,
              { path: args.path },
            );
          }
          if (opened.kind !== "preview") return toolErrorResult("Input preview unavailable.");
          const result = await readPreview(files, opened.reader, args, api, context).catch(
            (error: unknown) => {
              if (
                error instanceof Error &&
                /^Offset \d+ is beyond end of file \(\d+ lines total\)$/.test(error.message)
              )
                throw error;
              throw assetError(error, args.path, context);
            },
          );
          if (result.kind || !result.diagnostics) return result;
          return {
            ...result,
            diagnostics: result.diagnostics.map((item) => ({
              ...item,
              message: item.message.replace(/ Use bash: .*/, ""),
            })),
          };
        }
        return await executeUniversalRead(args, api, context, files, deps);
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
  { config, getIndex }: ReadDeps,
) {
  const guide = guidePath(args.path);
  if (guide !== undefined) {
    if (config().genui === false)
      throw new Error("GenUI is turned off in Settings. Reply in Markdown.");
    return resourceLines(guideText(guide), args);
  }
  if (!args.path.startsWith("eevee:")) return files.execute(args, api, context);
  const routerHint = (entryId: number) =>
    api.conversationId === ROOT_CONVERSATION_ID && config().toolPolicy?.router?.history !== false
      ? `Use history read with range=m-${entryId} for character pagination.`
      : undefined;
  const requestId = /^eevee:input\/([A-Za-z0-9._:-]{1,128})$/.exec(args.path)?.[1];
  if (requestId) {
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
  const ref = parseReadRef(args.path);
  if (!ref) throw new Error(`Invalid Eevee link: ${args.path}.`);
  if (ref.kind === "file") {
    const { nativePath: path, base } = await locateToolPath(config, ref, "read");
    if (!ref.workspace) api.diagnostic({ severity: "info", message: `Workspace file: ${base}` });
    const input =
      ref.start !== undefined && args.offset === undefined && args.limit === undefined
        ? { path, offset: ref.start, limit: (ref.end ?? ref.start) - ref.start + 1 }
        : { ...args, path };
    const env = api.env && exactFileEnv(api.env, path);
    return files.execute(input, { ...api, env }, context);
  }
  if (
    ref.projectId !== undefined &&
    ref.projectId !== (await api.snapshot(ProjectIndexDoc, context))?.projectId
  )
    throw new Error("This link belongs to another project.");

  if (ref.kind === "message" && ref.workerId === undefined) {
    if (!getIndex) throw new Error("History is unavailable.");
    const message = routerMessage(await getIndex(context), ref.entryId);
    const page = resourceLines(eventBody(message), args, routerHint(ref.entryId));
    return api.commit((tx) => sourcePage(tx, { entryId: ref.entryId }, page), context);
  }

  return api.commit(async (tx) => {
    if (ref.kind === "ticket") {
      const { basePath, query } = parseTicketPath(args.path);
      const ticket = await requireTicketInTx(tx, ref.ticketId);
      const { revision } = ticket;
      if (query.revision !== undefined && query.revision !== revision)
        throw new Error(
          `Ticket ${ref.ticketId} is now revision ${revision}, not revision ${query.revision} from your earlier page. Do not splice pages across revisions; re-read the current content from ${ticketPageHref(basePath, revision, { offset: 1 })} or ${basePath}.`,
        );
      const { bodyLength, ...page } = ticketPageLines(await routerTicketViewInTx(tx, ticket), {
        basePath,
        revision,
        offset: query.offset ?? args.offset,
        limit: query.limit ?? args.limit,
        charOffset: query.charOffset,
      });
      return sourcePage(tx, { ticketId: ticket.id, revision }, page, bodyLength);
    }

    const workerId = ref.workerId as WorkerId;
    const { worker, ticket } = await requireWorkerInTx(tx, workerId);
    if (ref.kind === "worker") {
      const { text } = await workerResultInTx(tx, worker);
      const { text: summary } = await workerSummaryInTx(tx, worker);
      const page = resourceLines(
        [
          summary,
          `Link: ${workerReplyLink(worker) ?? "none"}`,
          text !== undefined ? `Latest reply:\n${text}` : "Latest reply: (none)",
        ].join("\n"),
        args,
      );
      return worker.reply ? sourcePage(tx, { entryId: worker.reply.entryId }, page) : page;
    }

    const entry = await tx.entry(ref.entryId as EntryId);
    const conversationId = workerConversationId(workerId);
    if (!entry || entry.conversationId !== conversationId)
      throw new Error(
        `Message eevee:${workerId}/m-${ref.entryId} was not found in Worker ${workerId}'s conversation.`,
      );
    const task = reportTask(entry);
    const text = task
      ? await reportBody(tx, { kind: "worker", workerId, ticketId: ticket.id }, task)
      : (entry.model ?? [])
          .map((message) => contentText(message.content))
          .filter(Boolean)
          .join("\n");
    if (text === undefined) throw new Error(`Report ${args.path} is unavailable.`);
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
