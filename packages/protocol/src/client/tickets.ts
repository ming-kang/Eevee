import {
  type OkResponse,
  OkResponseSchema,
  type StreamEndEvent,
  StreamEndEventSchema,
  type TaskListStatusFilter,
  type TaskReadMode,
  type TicketId,
} from "../schemas/common.ts";
import type { CompactConversationRequest, ListEntriesResponse } from "../schemas/conversation.ts";
import {
  type BackgroundTaskRecord,
  type CloseTicketRequest,
  type CreateTicketRequest,
  type DeleteTicketResponse,
  DeleteTicketResponseSchema,
  type EditTicketRequest,
  type KillTicketTaskResponse,
  KillTicketTaskResponseSchema,
  type ListTicketTasksResponse,
  ListTicketTasksResponseSchema,
  type OutputSlice,
  type ReadTicketTaskResponse,
  ReadTicketTaskResponseSchema,
  type SendTicketMessageRequest,
  type StartTicketRequest,
  TaskStreamChunkEventSchema,
  TaskStreamSnapshotEventSchema,
  TaskStreamStatusEventSchema,
  type TicketViewResponse,
  TicketViewResponseSchema,
} from "../schemas/ticket.ts";
import {
  type ConversationStreamEvent,
  type ListEntriesOptions,
  listConversationEntries,
  type StreamConversationOptions,
  streamConversationView,
} from "./conversation-stream.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type ListTasksOptions = {
  readonly status?: TaskListStatusFilter;
  readonly limit?: number;
  readonly signal?: AbortSignal;
};

export type ReadTaskOptions = {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly endByte?: number;
  readonly filter?: string;
  readonly contextLines?: number;
  readonly signal?: AbortSignal;
};

export type StreamTaskOptions = {
  readonly mode?: TaskReadMode;
  readonly bytes?: number;
  readonly sinceBytes?: number;
  readonly signal?: AbortSignal;
};

export type TaskStreamEvent =
  | {
      readonly type: "snapshot";
      readonly task: BackgroundTaskRecord;
      readonly output: OutputSlice;
    }
  | {
      readonly type: "chunk";
      readonly text: string;
      readonly fromByte: number;
      readonly endByte: number;
      readonly totalBytes: number;
    }
  | { readonly type: "status"; readonly task: BackgroundTaskRecord }
  | {
      readonly type: "end";
      readonly reason: StreamEndEvent["reason"];
      readonly message?: string;
    };

function ticketBasePath(projectId: string, ticketId: TicketId): string {
  return `/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}`;
}

export function createTicketsClient(transport: HttpTransport) {
  return {
    createTicket(
      projectId: string,
      input: CreateTicketRequest,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.post(
        `/projects/${encodeURIComponent(projectId)}/tickets`,
        TicketViewResponseSchema,
        input,
        signal,
      );
    },

    editTicket(
      projectId: string,
      ticketId: TicketId,
      input: EditTicketRequest,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.patch(
        ticketBasePath(projectId, ticketId),
        TicketViewResponseSchema,
        input,
        signal,
      );
    },

    deleteTicket(
      projectId: string,
      ticketId: TicketId,
      signal?: AbortSignal,
    ): Promise<DeleteTicketResponse> {
      return transport.del(ticketBasePath(projectId, ticketId), DeleteTicketResponseSchema, signal);
    },

    startTicket(
      projectId: string,
      ticketId: TicketId,
      input?: StartTicketRequest,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/start`,
        TicketViewResponseSchema,
        input,
        signal,
      );
    },

    sendTicketMessage(
      projectId: string,
      ticketId: TicketId,
      input: SendTicketMessageRequest,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/send`,
        TicketViewResponseSchema,
        input,
        signal,
      );
    },

    pauseTicket(
      projectId: string,
      ticketId: TicketId,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/pause`,
        TicketViewResponseSchema,
        undefined,
        signal,
      );
    },

    retryTicket(
      projectId: string,
      ticketId: TicketId,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/retry`,
        TicketViewResponseSchema,
        undefined,
        signal,
      );
    },

    acceptTicket(
      projectId: string,
      ticketId: TicketId,
      input?: CloseTicketRequest,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/accept`,
        TicketViewResponseSchema,
        input,
        signal,
      );
    },

    cancelTicket(
      projectId: string,
      ticketId: TicketId,
      input?: CloseTicketRequest,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/cancel`,
        TicketViewResponseSchema,
        input,
        signal,
      );
    },

    forkTicket(
      projectId: string,
      ticketId: TicketId,
      signal?: AbortSignal,
    ): Promise<TicketViewResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/fork`,
        TicketViewResponseSchema,
        undefined,
        signal,
      );
    },

    compactTicket(
      projectId: string,
      ticketId: TicketId,
      input?: CompactConversationRequest,
      signal?: AbortSignal,
    ): Promise<OkResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/compact`,
        OkResponseSchema,
        input,
        signal,
      );
    },

    listTicketEntries(
      projectId: string,
      ticketId: TicketId,
      opts?: ListEntriesOptions,
    ): Promise<ListEntriesResponse> {
      return listConversationEntries(
        transport,
        `${ticketBasePath(projectId, ticketId)}/entries`,
        opts,
      );
    },

    streamTicket(
      projectId: string,
      ticketId: TicketId,
      opts?: StreamConversationOptions,
    ): AsyncGenerator<ConversationStreamEvent> {
      return streamConversationView(
        transport,
        `${ticketBasePath(projectId, ticketId)}/stream`,
        opts,
      );
    },

    listTicketTasks(
      projectId: string,
      ticketId: TicketId,
      opts?: ListTasksOptions,
    ): Promise<ListTicketTasksResponse> {
      const query = buildQuery({ status: opts?.status, limit: opts?.limit });
      return transport.get(
        `${ticketBasePath(projectId, ticketId)}/tasks${query}`,
        ListTicketTasksResponseSchema,
        opts?.signal,
      );
    },

    readTicketTask(
      projectId: string,
      ticketId: TicketId,
      taskId: string,
      opts?: ReadTaskOptions,
    ): Promise<ReadTicketTaskResponse> {
      const query = buildQuery({
        mode: opts?.mode,
        bytes: opts?.bytes,
        sinceBytes: opts?.sinceBytes,
        endByte: opts?.endByte,
        filter: opts?.filter,
        contextLines: opts?.contextLines,
      });
      return transport.get(
        `${ticketBasePath(projectId, ticketId)}/tasks/${encodeURIComponent(taskId)}${query}`,
        ReadTicketTaskResponseSchema,
        opts?.signal,
      );
    },

    streamTicketTask(
      projectId: string,
      ticketId: TicketId,
      taskId: string,
      opts?: StreamTaskOptions,
    ): AsyncGenerator<TaskStreamEvent> {
      const query = buildQuery({
        mode: opts?.mode,
        bytes: opts?.bytes,
        sinceBytes: opts?.sinceBytes,
      });
      const path = `${ticketBasePath(projectId, ticketId)}/tasks/${encodeURIComponent(taskId)}/stream${query}`;
      return transport.streamDecodedSse<TaskStreamEvent>(
        path,
        { signal: opts?.signal, isTerminal: (event) => event.type === "end" },
        (sse) => {
          if (sse.event === "snapshot") {
            const parsed = transport.decodeSseEvent(
              sse,
              TaskStreamSnapshotEventSchema,
              "task snapshot SSE payload",
            );
            return { type: "snapshot", task: parsed.task, output: parsed.output };
          }
          if (sse.event === "chunk") {
            const parsed = transport.decodeSseEvent(
              sse,
              TaskStreamChunkEventSchema,
              "task chunk SSE payload",
            );
            return {
              type: "chunk",
              text: parsed.text,
              fromByte: parsed.fromByte,
              endByte: parsed.endByte,
              totalBytes: parsed.totalBytes,
            };
          }
          if (sse.event === "status") {
            const parsed = transport.decodeSseEvent(
              sse,
              TaskStreamStatusEventSchema,
              "task status SSE payload",
            );
            return { type: "status", task: parsed.task };
          }
          if (sse.event === "end") {
            const parsed = transport.decodeSseEvent(
              sse,
              StreamEndEventSchema,
              "task end SSE payload",
            );
            return {
              type: "end",
              reason: parsed.reason,
              ...(parsed.message === undefined ? {} : { message: parsed.message }),
            };
          }
          return undefined;
        },
      );
    },

    killTicketTask(
      projectId: string,
      ticketId: TicketId,
      taskId: string,
      signal?: AbortSignal,
    ): Promise<KillTicketTaskResponse> {
      return transport.post(
        `${ticketBasePath(projectId, ticketId)}/tasks/${encodeURIComponent(taskId)}/kill`,
        KillTicketTaskResponseSchema,
        undefined,
        signal,
      );
    },
  };
}

export type TicketsClient = ReturnType<typeof createTicketsClient>;
