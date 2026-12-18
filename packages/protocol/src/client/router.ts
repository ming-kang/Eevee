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
  type SendMessageRequest,
  type SendRouterMessageResponse,
  SendRouterMessageResponseSchema,
} from "../schemas/conversation.ts";
import {
  type ConversationStreamEvent,
  type ListEntriesOptions,
  listConversationEntries,
  type StreamConversationOptions,
  streamConversationView,
} from "./conversation-stream.ts";
import type { HttpTransport } from "./transport.ts";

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

    pauseRouter(projectId: ProjectId, signal?: AbortSignal): Promise<OkResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/pause`,
        OkResponseSchema,
        undefined,
        signal,
      );
    },

    stopRouter(projectId: ProjectId, signal?: AbortSignal): Promise<RestoreRouterInputsResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/pause?restore=true`,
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
