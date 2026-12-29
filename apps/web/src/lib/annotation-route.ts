import {
  type Annotation,
  MAX_SERIAL,
  type ProjectId,
  repliedEntry,
  WorkerId,
} from "@eevee/protocol";
import type { ProjectRoute } from "../route.ts";

export function entryNumber(text?: string) {
  if (!text || !/^[1-9]\d*$/.test(text)) return;
  const id = Number(text);
  return Number.isSafeInteger(id) ? id : undefined;
}

export function sourceRoute(
  projectId: ProjectId,
  { source, replyTo }: Annotation,
): ProjectRoute | undefined {
  if (source?.kind === "file") {
    const { path, workspace, start, end, diff, revision, page } = source;
    if (!diff && !revision && page && page > 0 && Number.isSafeInteger(page))
      return { projectId, view: "file", ws: workspace, path, page, mode: "preview" };
    const line = start ? (end && end !== start ? `${start}-${end}` : String(start)) : undefined;
    return {
      projectId,
      view: "file",
      ws: workspace,
      path,
      line,
      mode: revision || diff ? "diff" : "source",
      revision,
    };
  }
  if (source?.kind === "ticket") return { projectId, view: "ticket", ticketId: source.ticketId };
  if (source?.kind !== "message") return;
  const match = /^(?:(?:thought|error|tool):)?(\d+)(?::|$)/.exec(source.key);
  const entryId = repliedEntry(replyTo) ?? entryNumber(match?.[1]);
  if (!entryId) return;
  const entry = String(entryId);
  if (source.ticketId) {
    if (
      source.conversationId > MAX_SERIAL ||
      source.conversationId < 1 ||
      !Number.isSafeInteger(source.conversationId)
    )
      return;
    return {
      projectId,
      view: "ticket",
      ticketId: source.ticketId,
      workerId: WorkerId.from(source.conversationId),
      entry,
    };
  }
  return { projectId, view: "board", panel: "chat", entry };
}
