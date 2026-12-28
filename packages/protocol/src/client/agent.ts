import type { ProjectId } from "../ids.ts";
import type { AgentRef } from "../schemas/common.ts";
import {
  type CompactionFiles,
  CompactionFilesSchema,
  type ListEntriesResponse,
} from "../schemas/conversation.ts";
import {
  type ConversationStreamEvent,
  type ListEntriesOptions,
  listConversationEntries,
  type StreamConversationOptions,
  streamConversationView,
} from "./conversation-stream.ts";
import type { HttpTransport } from "./transport.ts";

export function agentPath(projectId: ProjectId, ref: AgentRef): string {
  const project = `/projects/${encodeURIComponent(projectId)}`;
  return ref.kind === "router"
    ? `${project}/router`
    : `${project}/tickets/${encodeURIComponent(ref.ticketId)}/workers/${encodeURIComponent(ref.workerId)}`;
}

export function createAgentClient(transport: HttpTransport) {
  return {
    listAgentEntries(
      projectId: ProjectId,
      ref: AgentRef,
      opts?: ListEntriesOptions,
    ): Promise<ListEntriesResponse> {
      return listConversationEntries(transport, `${agentPath(projectId, ref)}/entries`, opts);
    },

    getCompactionFiles(
      projectId: ProjectId,
      ref: AgentRef,
      entryId: number,
      signal?: AbortSignal,
    ): Promise<CompactionFiles> {
      return transport.get(
        `${agentPath(projectId, ref)}/entries/${entryId}/files`,
        CompactionFilesSchema,
        signal,
      );
    },

    streamAgent(
      projectId: ProjectId,
      ref: AgentRef,
      opts?: StreamConversationOptions,
    ): AsyncGenerator<ConversationStreamEvent> {
      return streamConversationView(transport, `${agentPath(projectId, ref)}/stream`, opts);
    },
  };
}
