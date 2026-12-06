import type { InboxId } from "../schemas/common.ts";
import {
  type AnswerInboxRequest,
  type InboxItemResponse,
  InboxItemResponseSchema,
  ListInboxResponseSchema,
} from "../schemas/inbox.ts";
import type { HttpTransport } from "./transport.ts";

export function createInboxClient(transport: HttpTransport) {
  return {
    listInbox: (projectId: string, signal?: AbortSignal) =>
      transport.get(
        `/projects/${encodeURIComponent(projectId)}/inbox`,
        ListInboxResponseSchema,
        signal,
      ),
    answerInbox(
      projectId: string,
      inboxId: InboxId,
      input: AnswerInboxRequest,
      signal?: AbortSignal,
    ): Promise<InboxItemResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/inbox/${encodeURIComponent(inboxId)}/answer`,
        InboxItemResponseSchema,
        input,
        signal,
      );
    },

    dismissInbox(
      projectId: string,
      inboxId: InboxId,
      signal?: AbortSignal,
    ): Promise<InboxItemResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/inbox/${encodeURIComponent(inboxId)}/dismiss`,
        InboxItemResponseSchema,
        undefined,
        signal,
      );
    },
  };
}

export type InboxClient = ReturnType<typeof createInboxClient>;
