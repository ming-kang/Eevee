import { type OkResponse, OkResponseSchema } from "../schemas/common.ts";
import type { CompactConversationRequest, ListEntriesResponse } from "../schemas/conversation.ts";
import type { SendMessageRequest } from "../schemas/ticket.ts";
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
    sendRouterMessage(
      projectId: string,
      input: SendMessageRequest,
      signal?: AbortSignal,
    ): Promise<OkResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/messages`,
        OkResponseSchema,
        input,
        signal,
      );
    },

    pauseRouter(projectId: string, signal?: AbortSignal): Promise<OkResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/pause`,
        OkResponseSchema,
        undefined,
        signal,
      );
    },

    retryRouter(projectId: string, signal?: AbortSignal): Promise<OkResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/retry`,
        OkResponseSchema,
        undefined,
        signal,
      );
    },

    compactRouter(
      projectId: string,
      input?: CompactConversationRequest,
      signal?: AbortSignal,
    ): Promise<OkResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/compact`,
        OkResponseSchema,
        input,
        signal,
      );
    },

    listRouterEntries(projectId: string, opts?: ListEntriesOptions): Promise<ListEntriesResponse> {
      return listConversationEntries(
        transport,
        `/projects/${encodeURIComponent(projectId)}/router/entries`,
        opts,
      );
    },

    streamRouter(
      projectId: string,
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

export type RouterClient = ReturnType<typeof createRouterClient>;
