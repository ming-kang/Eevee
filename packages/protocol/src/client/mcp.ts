import type { Schema } from "@earendil-works/pi-schema";
import type { ProjectId } from "../ids.ts";
import { parseWithSchema } from "../schemas/common.ts";
import {
  type McpLogsResponse,
  McpLogsResponseSchema,
  type McpStateResponse,
  type ProjectMcpStateResponse,
  type PutMcpConfigRequest,
  type ReconnectMcpRequest,
  type ReconnectMcpResponse,
  ReconnectMcpResponseSchema,
  type UpsertMcpServerRequest,
} from "../schemas/mcp.ts";
import { createLoginClient } from "./providers.ts";
import type { HttpTransport } from "./transport.ts";

export type ScopedMcpClient<
  TState extends McpStateResponse | ProjectMcpStateResponse =
    | McpStateResponse
    | ProjectMcpStateResponse,
> = ReturnType<typeof createLoginClient> & {
  getState(signal?: AbortSignal): Promise<TState>;
  streamState(options?: { signal?: AbortSignal }): AsyncGenerator<TState, void, unknown>;
  putConfig(input: PutMcpConfigRequest, signal?: AbortSignal): Promise<TState>;
  upsertServer(
    serverName: string,
    input: UpsertMcpServerRequest,
    signal?: AbortSignal,
  ): Promise<TState>;
  deleteServer(serverName: string, signal?: AbortSignal): Promise<TState>;
  reconnect(input?: ReconnectMcpRequest, signal?: AbortSignal): Promise<ReconnectMcpResponse>;
  getLogs(serverName: string, signal?: AbortSignal): Promise<McpLogsResponse>;
};

export function createScopedMcpClient<
  TState extends McpStateResponse | ProjectMcpStateResponse =
    | McpStateResponse
    | ProjectMcpStateResponse,
>(
  transport: HttpTransport,
  stateSchema: Schema<TState>,
  projectId?: ProjectId,
): ScopedMcpClient<TState> {
  const prefix =
    projectId === undefined ? "/mcp" : `/projects/${encodeURIComponent(projectId)}/mcp`;
  return {
    ...createLoginClient(transport, (id) => `${prefix}/servers/${encodeURIComponent(id)}`),
    getState(signal?: AbortSignal): Promise<TState> {
      return transport.get(prefix, stateSchema, signal);
    },

    async *streamState(options?: { signal?: AbortSignal }): AsyncGenerator<TState, void, unknown> {
      type Frame = { type: "state"; state: TState } | { type: "end" };
      for await (const frame of transport.stream<Frame>(
        `${prefix}/state/stream`,
        { signal: options?.signal, isTerminal: (item) => item.type === "end" },
        (event, data) => {
          if (event === "state") {
            return { type: "state", state: parseWithSchema(stateSchema, data, "mcp state") };
          }
          if (event === "end") return { type: "end" };
          return undefined;
        },
      )) {
        if (frame.type === "end") return;
        yield frame.state;
      }
    },

    putConfig(input: PutMcpConfigRequest, signal?: AbortSignal): Promise<TState> {
      return transport.put(prefix, stateSchema, input, signal);
    },

    upsertServer(
      serverName: string,
      input: UpsertMcpServerRequest,
      signal?: AbortSignal,
    ): Promise<TState> {
      return transport.put(
        `${prefix}/servers/${encodeURIComponent(serverName)}`,
        stateSchema,
        input,
        signal,
      );
    },

    deleteServer(serverName: string, signal?: AbortSignal): Promise<TState> {
      return transport.del(
        `${prefix}/servers/${encodeURIComponent(serverName)}`,
        stateSchema,
        signal,
      );
    },

    reconnect(
      input: ReconnectMcpRequest = {},
      signal?: AbortSignal,
    ): Promise<ReconnectMcpResponse> {
      return transport.post(`${prefix}/reconnect`, ReconnectMcpResponseSchema, input, signal);
    },

    getLogs(serverName: string, signal?: AbortSignal): Promise<McpLogsResponse> {
      return transport.get(
        `${prefix}/servers/${encodeURIComponent(serverName)}/logs`,
        McpLogsResponseSchema,
        signal,
      );
    },
  };
}
