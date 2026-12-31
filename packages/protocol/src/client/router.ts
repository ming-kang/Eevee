import type { ProjectId } from "../ids.ts";
import { type OkResponse, OkResponseSchema, parseWithSchema } from "../schemas/common.ts";
import {
  type AssetAttachment,
  AssetAttachmentSchema,
  type CompactConversationRequest,
  type CompactConversationResponse,
  CompactConversationResponseSchema,
  type ListPromptTemplatesResponse,
  ListPromptTemplatesResponseSchema,
  type ProjectAssetUsage,
  ProjectAssetUsageSchema,
  type RestoreRouterInputsResponse,
  RestoreRouterInputsResponseSchema,
  type SendMessageRequest,
  type SendRouterMessageResponse,
  SendRouterMessageResponseSchema,
  type UploadAssetRequest,
  UploadAssetRequestSchema,
} from "../schemas/conversation.ts";
import {
  type FileThreadsQuery,
  type FileThreadsResponse,
  FileThreadsResponseSchema,
} from "../schemas/threads.ts";
import {
  type MarkRequest,
  type MarkResponse,
  MarkResponseSchema,
  type RouterCalendar,
  type RouterCalendarQuery,
  RouterCalendarSchema,
  type RouterMessageLookup,
  type RouterMessageLookupResponse,
  RouterMessageLookupResponseSchema,
  type TreePage,
  TreePageSchema,
  type TreeQuery,
} from "../schemas/tree.ts";
import {
  type RouterTurnsPage,
  RouterTurnsPageSchema,
  type RouterTurnsQuery,
} from "../schemas/turns.ts";
import { buildQuery, EeveeConnectionError, type HttpTransport } from "./transport.ts";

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
    projectAssetUsage(projectId: ProjectId, signal?: AbortSignal): Promise<ProjectAssetUsage> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/asset-usage`,
        ProjectAssetUsageSchema,
        signal,
      );
    },
    discardProjectAsset(
      projectId: ProjectId,
      assetId: string,
      signal?: AbortSignal,
    ): Promise<OkResponse> {
      return transport.del(
        `/projects/${encodeURIComponent(projectId)}/assets/${encodeURIComponent(assetId)}`,
        OkResponseSchema,
        signal,
      );
    },
    async uploadAsset(
      projectId: ProjectId,
      input: UploadAssetRequest,
      file: Blob,
      signal?: AbortSignal,
    ): Promise<AssetAttachment> {
      parseWithSchema(UploadAssetRequestSchema, input, "UploadAssetRequest");
      if (input.size !== file.size) throw new Error("Attachment size does not match the upload.");
      const path = `/projects/${encodeURIComponent(projectId)}/assets${buildQuery(input)}`;
      try {
        return await transport.postBlob(path, AssetAttachmentSchema, file, signal);
      } catch (error) {
        if (!(error instanceof EeveeConnectionError) || signal?.aborted) throw error;
        return transport.get(path, AssetAttachmentSchema, signal);
      }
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

    listRouterReturns(
      projectId: ProjectId,
      signal?: AbortSignal,
    ): Promise<RestoreRouterInputsResponse> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/router/returns`,
        RestoreRouterInputsResponseSchema,
        signal,
      );
    },

    dismissRouterReturn(
      projectId: ProjectId,
      id: number,
      signal?: AbortSignal,
    ): Promise<OkResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/returns/dismiss`,
        OkResponseSchema,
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

    getRouterCalendar(
      projectId: ProjectId,
      query: RouterCalendarQuery,
      signal?: AbortSignal,
    ): Promise<RouterCalendar> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/router/calendar${buildQuery(query)}`,
        RouterCalendarSchema,
        signal,
      );
    },

    getRouterTurns(
      projectId: ProjectId,
      query: RouterTurnsQuery = {},
      signal?: AbortSignal,
    ): Promise<RouterTurnsPage> {
      return transport.get(
        `/projects/${encodeURIComponent(projectId)}/router/turns${buildQuery(query)}`,
        RouterTurnsPageSchema,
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

    lookupRouterMessages(
      projectId: ProjectId,
      input: RouterMessageLookup,
      signal?: AbortSignal,
    ): Promise<RouterMessageLookupResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/router/messages/lookup`,
        RouterMessageLookupResponseSchema,
        input,
        signal,
      );
    },

    markRouterMessage(
      projectId: ProjectId,
      input: MarkRequest,
      signal?: AbortSignal,
    ): Promise<MarkResponse> {
      return transport.patch(
        `/projects/${encodeURIComponent(projectId)}/router/mark`,
        MarkResponseSchema,
        input,
        signal,
      );
    },
  };
}
