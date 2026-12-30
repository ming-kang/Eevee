import type { AgentRef } from "@eevee/protocol";
import type { ProjectRoute } from "../route.ts";

export type SourceTarget = { owner: AgentRef; entryId: number };

export function sourceJumpRoute(
  route: ProjectRoute,
  { owner, entryId }: SourceTarget,
): ProjectRoute {
  const entry = String(entryId);
  if (owner.kind === "worker") {
    return {
      projectId: route.projectId,
      view: "ticket",
      ticketId: owner.ticketId,
      workerId: owner.workerId,
      panel: undefined,
      entry,
    };
  }
  return { ...route, panel: "chat", entry };
}
