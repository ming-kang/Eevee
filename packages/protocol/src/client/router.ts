import type { ProjectId } from "../ids.ts";
import { type OkResponse, OkResponseSchema } from "../schemas/common.ts";
import {
  type CompactConversationRequest,
  type CompactConversationResponse,
  CompactConversationResponseSchema,
  type ListEntriesResponse,
  type ListPromptTemplatesResponse,
  ListPromptTemplatesResponseSchema,
  type RestoreRouterInputsResponse,
  RestoreRouterInputsResponseSchema,
  type RouterMessageResponse,
  RouterMessageResponseSchema,
  type SendMessageRequest,
  type SendRouterMessageResponse,
  SendRouterMessageResponseSchema,
} from "../schemas/conversation.ts";
import {
  type FileThreadsQuery,
  type FileThreadsResponse,
  FileThreadsResponseSchema,
} from "../schemas/threads.ts";
import {
  type MarkRequest,
  type TreePage,
  TreePageSchema,
  type TreeQuery,
} from "../schemas/tree.ts";
import {
  type ConversationStreamEvent,
  type ListEntriesOptions,
  listConversationEntries,
  type StreamConversationOptions,
  streamConversationView,
} from "./conversation-stream.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export function createRouterClient(transport: HttpTransport) {
  return {
    listPromptTemplates(
      projectId: ProjectId,
      signal?: AbortSignal,
    ): Promise<ListPromptTemplatesResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/router/prompt-templates`,
        ListPromptTemplatesResponseSchema,
        signal,
      );
    },
    sendRouterMessage(
      projectId: ProjectId,
      input: SendMessageRequest,
      signal?: AbortSignal,
    ): Promise<SendRouterMessageResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/messages`,
        SendRouterMessageResponseSchema,
        input,
        signal,
      );
    },

    getRouterMessage(
      projectId: ProjectId,
      entryId: number,
      signal?: AbortSignal,
    ): Promise<RouterMessageResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/router/messages/${entryId}`,
        RouterMessageResponseSchema,
        signal,
      );
    },

    stopRouter(projectId: ProjectId, signal?: AbortSignal): Promise<RestoreRouterInputsResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/stop`,
        RestoreRouterInputsResponseSchema,
        undefined,
        signal,
      );
    },

    withdrawRouterInput(
      projectId: ProjectId,
      id: number,
      signal?: AbortSignal,
    ): Promise<RestoreRouterInputsResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/queue/withdraw`,
        RestoreRouterInputsResponseSchema,
        { id },
        signal,
      );
    },

    retryRouter(projectId: ProjectId, signal?: AbortSignal): Promise<OkResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/retry`,
        OkResponseSchema,
        undefined,
        signal,
      );
    },

    compactRouter(
      projectId: ProjectId,
      input?: CompactConversationRequest,
      signal?: AbortSignal,
    ): Promise<CompactConversationResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/compact`,
        CompactConversationResponseSchema,
        input,
        signal,
      );
    },

    getRouterTree(
      projectId: ProjectId,
      query: TreeQuery = {},
      signal?: AbortSignal,
    ): Promise<TreePage> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/router/tree${buildQuery(query)}`,
        TreePageSchema,
        signal,
      );
    },

    listFileThreads(
      projectId: ProjectId,
      query: FileThreadsQuery,
      signal?: AbortSignal,
    ): Promise<FileThreadsResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/router/threads${buildQuery(query)}`,
        FileThreadsResponseSchema,
        signal,
      );
    },

    markRouterMessage(
      projectId: ProjectId,
      input: MarkRequest,
      signal?: AbortSignal,
    ): Promise<OkResponse> {
      return transport.patch(
        `/projects/${encodeURIComponent(projectId)}/router/mark`,
        OkResponseSchema,
        input,
        signal,
      );
    },

    listRouterEntries(
      projectId: ProjectId,
      opts?: ListEntriesOptions,
    ): Promise<ListEntriesResponse> {
      return listConversationEntries(
        transport,
        `/projects/${encodeURIComponent(projectId)}/router/entries`,
        opts,
      );
    },

    streamRouter(
      projectId: ProjectId,
      opts?: StreamConversationOptions,
    ): AsyncGenerator<ConversationStreamEvent> {
      return streamConversationView(
        transport,
        `/projects/${encodeURIComponent(projectId)}/router/stream`,
        opts,
      );
    },
  };
}
