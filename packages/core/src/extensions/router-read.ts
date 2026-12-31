import { resolve } from "node:path";
import { contentText } from "@earendil-works/pi-ai";
import {
  type EntryId,
  ROOT_CONVERSATION_ID,
  type ToolDiagnostic,
  wrapTool,
} from "@earendil-works/pi-durable";
import { createReadTool, type ReadToolInput } from "@earendil-works/pi-durable/tools";
import { DEFAULT_MAX_BYTES, truncateHead, utf8HeadClip } from "@eevee/agent";
import {
  type EeveeFileRef,
  guidePath,
  parseEeveeRef,
  resolveWorkspaceIndex,
  type WorkerId,
  type Workspace,
  workspaceRoot,
} from "@eevee/protocol";
import { ProjectIndexDoc } from "../docs.ts";
import { guideText } from "../guides.ts";
import { originalInput } from "../history/projection.ts";
import { routerMessage } from "../history/read.ts";
import { eventBody, type RouterHistoryAccess } from "../history/records.ts";
import { visibleRouterInput } from "../history/visibility.ts";
import { type VerifiedInputAsset, visibleInputAsset } from "../input-assets.ts";
import type { ProjectConfig } from "../project-config.ts";
import { routerTicketViewInTx, workerReplyLink, workerSummaryInTx } from "../router-tickets.ts";
import { parseTicketPath, ticketPageHref, ticketPageLines } from "../ticket-page.ts";
import { workerResultInTx } from "../ticket-results.ts";
import { requireTicketInTx, requireWorkerInTx } from "../ticket-store.ts";
import { workerConversationId } from "../ticket-workers.ts";
import { reportBody, reportTask } from "../worker-message-window.ts";
import { resolveUniqueWorkspacePath } from "../workspace-paths.ts";
import { toolErrorResult } from "./tool-result.ts";

export type OpenInputAsset = (
  asset: VerifiedInputAsset,
) => Promise<{ path: string; workingCopy: boolean }>;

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
      "Read an imported file by its eevee:asset/… reference. Other binary formats return a temporary working copy for local tools.",
    "Workspace links (eevee:file/src/main.ts#L2-L5) select lines unless offset or limit is supplied, which pages the whole file instead.",
  ]
    .filter(Boolean)
    .join(" ");
  return wrapTool(createReadTool(), (files) => ({
    ...files,
    description: `${files.description} ${links}`,
    async execute(args, api, context) {
      try {
        if (args.path.startsWith("eevee:asset/")) {
          if (!openAsset) return toolErrorResult("Input asset unavailable.");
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

async function workspaceRead(
  args: ReadToolInput,
  ref: EeveeFileRef,
  workspaces: readonly Workspace[],
): Promise<ReadToolInput> {
  if (ref.diff || ref.heading !== undefined)
    throw new Error(
      "read cannot open diffs or heading anchors. Use a file link without ?diff or #heading, or specify #Lx-Ly.",
    );
  let workspace: string | undefined;
  if (ref.workspace !== undefined) {
    const index = resolveWorkspaceIndex(workspaces, ref.workspace);
    if (index === undefined) throw new Error(`Unknown or ambiguous workspace: ${ref.workspace}.`);
    workspace = workspaces[index]?.key;
  }
  const match = await resolveUniqueWorkspacePath(workspaces, { workspace, path: ref.path });
  const root = match && workspaceRoot(workspaces, match.target.workspace);
  if (!match || !root)
    throw new Error(`Missing or ambiguous workspace file: ${ref.path}. Specify ?workspace=<key>.`);
  const path = resolve(root.path, match.target.path);
  if (ref.start === undefined || args.offset !== undefined || args.limit !== undefined)
    return { ...args, path };
  return { path, offset: ref.start, limit: (ref.end ?? ref.start) - ref.start + 1 };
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
    const visible = await api.commit(async (tx) => {
      const item = await tx.submissionByRequest(ROOT_CONVERSATION_ID, requestId);
      return visibleRouterInput(tx, item);
    }, context);
    if (!visible) throw new Error("Input unavailable.");
    const { entryId, input } = visible;
    return resourceLines(
      `[eevee:m-${entryId}] ${eventBody(originalInput(input))}`,
      args,
      routerHint(entryId),
    );
  }
  const ref = parseReadRef(args.path);
  if (!ref) throw new Error(`Invalid Eevee link: ${args.path}.`);
  if (ref.kind === "file")
    return files.execute(await workspaceRead(args, ref, config().workspaces), api, context);
  if (
    ref.projectId !== undefined &&
    ref.projectId !== (await api.snapshot(ProjectIndexDoc, context))?.projectId
  )
    throw new Error("This link belongs to another project.");

  if (ref.kind === "message" && ref.workerId === undefined) {
    if (!getIndex) throw new Error("History is unavailable.");
    const message = routerMessage(await getIndex(context), ref.entryId);
    return resourceLines(eventBody(message), args, routerHint(ref.entryId));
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
      return ticketPageLines(await routerTicketViewInTx(tx, ticket), {
        basePath,
        revision,
        offset: query.offset ?? args.offset,
        limit: query.limit ?? args.limit,
        charOffset: query.charOffset,
      });
    }

    const workerId = ref.workerId as WorkerId;
    const { worker, ticket } = await requireWorkerInTx(tx, workerId);
    if (ref.kind === "worker") {
      const { text } = await workerResultInTx(tx, worker);
      const { text: summary } = await workerSummaryInTx(tx, worker);
      return resourceLines(
        [
          summary,
          `Link: ${workerReplyLink(worker) ?? "none"}`,
          text !== undefined ? `Latest reply:\n${text}` : "Latest reply: (none)",
        ].join("\n"),
        args,
      );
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
    return resourceLines(
      `Worker ${workerId} · m-${ref.entryId}\n\n${text}`,
      args,
      !task &&
        api.conversationId === conversationId &&
        config().toolPolicy?.worker?.history !== false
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
