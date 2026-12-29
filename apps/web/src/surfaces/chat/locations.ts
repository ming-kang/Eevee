import { type AgentRef, type Annotation, formatEeveeRef } from "@eevee/protocol";
import { entryNumber } from "../../lib/annotation-route.ts";
import type { ProjectRoute } from "../../route.ts";
import type { ChatRow } from "./timeline.ts";

export function linkedEntry(route: ProjectRoute, owner: AgentRef) {
  const router = route.panel === "chat" || route.view === "board";
  if (owner.kind === "router") return router ? entryNumber(route.entry) : undefined;
  if (
    !router &&
    route.view === "ticket" &&
    route.ticketId === owner.ticketId &&
    route.workerId === owner.workerId
  )
    return entryNumber(route.entry);
}

export function messageAnnotation(
  owner: AgentRef,
  conversationId: number,
  entryId: number,
  excerpt: string,
): Annotation {
  const worker = owner.kind === "worker" ? owner : undefined;
  return {
    source: {
      kind: "message",
      conversationId,
      key: `${entryId}:0`,
      ...(worker && { ticketId: worker.ticketId }),
    },
    replyTo: formatEeveeRef({ kind: "message", entryId, workerId: worker?.workerId }),
    excerpt,
  };
}

export function targetRow(rows: readonly ChatRow[], id: number) {
  const direct = rows.find(
    (row) => row.entryId === id && (row.kind === "assistant" || row.kind === "user"),
  );
  if (direct) return direct;
  return rows.find((row) => {
    if (row.entryId === id) return true;
    if (row.kind === "process")
      return row.steps.some(
        (step) => step.entryId === id || (step.kind === "tool" && step.resultId === id),
      );
    if (row.kind === "completed") return row.tasks.some((task) => task.entryId === id);
    if (row.kind === "failure") return row.attempts.some((attempt) => attempt.entryId === id);
    return false;
  });
}

export function tailIdentity(row?: ChatRow) {
  if (!row) return "";
  switch (row.kind) {
    case "assistant":
      return `${row.key}:${row.text.length}:${row.streaming}`;
    case "process": {
      const last = row.steps.at(-1);
      const progress =
        last?.kind === "tool" ? last.status : last?.kind === "thinking" ? last.text.length : "";
      return `${row.key}:${last?.key}:${progress}`;
    }
    case "completed":
      return row.tasks.at(-1)?.key;
    case "failure":
      return `${row.key}:${row.attempts.length}:${row.state}`;
    default:
      return row.key;
  }
}

export function entryTop(offset: number, viewport: number) {
  return Math.round(offset - viewport * 0.3 + 1);
}
