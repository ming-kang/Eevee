import {
  type HealthResponse,
  HealthResponseSchema,
  type OkResponse,
  OkResponseSchema,
  type ReadinessReport,
  ReadinessReportSchema,
} from "../schemas/common.ts";
import type { ListDirectoriesQuery } from "../schemas/queries.ts";
import {
  type ConfigBundle,
  ConfigBundleSchema,
  type CreateWebSessionRequest,
  type CreateWebTicketResponse,
  CreateWebTicketResponseSchema,
  type EngineSettings,
  type EngineSettingsPatch,
  EngineSettingsSchema,
  type ListDirectoriesResponse,
  ListDirectoriesResponseSchema,
  type PickDirectoryRequest,
  type PickDirectoryResponse,
  PickDirectoryResponseSchema,
  type SystemDiagnosticsResponse,
  SystemDiagnosticsResponseSchema,
  type WebSessionResponse,
  WebSessionResponseSchema,
} from "../schemas/settings.ts";
import { buildQuery, type HttpTransport } from "./transport.ts";

export type ExportConfigOptions = {
  readonly includeSecrets?: boolean;
};

function isAbortSignal(value: ExportConfigOptions | AbortSignal | undefined): value is AbortSignal {
  return (
    value instanceof AbortSignal ||
    (typeof value === "object" &&
      value !== null &&
      "aborted" in value &&
      typeof value.aborted === "boolean")
  );
}

export function createSettingsClient(transport: HttpTransport) {
  return {
    getWebSession(signal?: AbortSignal): Promise<WebSessionResponse> {
      return transport.get("/auth/session", WebSessionResponseSchema, signal);
    },

    createWebSession(
      input: CreateWebSessionRequest,
      signal?: AbortSignal,
    ): Promise<WebSessionResponse> {
      return transport.post("/auth/session", WebSessionResponseSchema, input, signal);
    },

    logoutWebSession(signal?: AbortSignal): Promise<OkResponse> {
      return transport.post("/auth/logout", OkResponseSchema, {}, signal);
    },

    createWebTicket(signal?: AbortSignal): Promise<CreateWebTicketResponse> {
      return transport.post("/auth/web-ticket", CreateWebTicketResponseSchema, {}, signal);
    },

    health(signal?: AbortSignal): Promise<HealthResponse> {
      return transport.get("/health", HealthResponseSchema, signal);
    },

    ready(signal?: AbortSignal): Promise<ReadinessReport> {
      return transport.get("/ready", ReadinessReportSchema, signal);
    },

    getSettings(signal?: AbortSignal): Promise<EngineSettings> {
      return transport.get("/settings", EngineSettingsSchema, signal);
    },

    patchSettings(input: EngineSettingsPatch, signal?: AbortSignal): Promise<EngineSettings> {
      return transport.patch("/settings", EngineSettingsSchema, input, signal);
    },

    putSettings(input: EngineSettings, signal?: AbortSignal): Promise<EngineSettings> {
      return transport.put("/settings", EngineSettingsSchema, input, signal);
    },

    exportConfig(
      optionsOrSignal?: ExportConfigOptions | AbortSignal,
      signal?: AbortSignal,
    ): Promise<ConfigBundle> {
      const hasSignalFirst = isAbortSignal(optionsOrSignal);
      const options = hasSignalFirst ? undefined : optionsOrSignal;
      const effectiveSignal = hasSignalFirst ? optionsOrSignal : signal;
      const query = buildQuery({
        includeSecrets: options?.includeSecrets === true ? true : undefined,
      });
      return transport.get(`/config/export${query}`, ConfigBundleSchema, effectiveSignal);
    },

    importConfig(input: ConfigBundle, signal?: AbortSignal): Promise<ConfigBundle> {
      return transport.post("/config/import", ConfigBundleSchema, input, signal);
    },

    pickDirectory(
      input?: PickDirectoryRequest,
      signal?: AbortSignal,
    ): Promise<PickDirectoryResponse> {
      return transport.post("/fs/pick-directory", PickDirectoryResponseSchema, input ?? {}, signal);
    },

    listDirectories(
      params?: ListDirectoriesQuery,
      signal?: AbortSignal,
    ): Promise<ListDirectoriesResponse> {
      const query = buildQuery({ path: params?.path, limit: params?.limit });
      return transport.get(`/fs/directories${query}`, ListDirectoriesResponseSchema, signal);
    },

    getDiagnostics(signal?: AbortSignal): Promise<SystemDiagnosticsResponse> {
      return transport.get("/system/diagnostics", SystemDiagnosticsResponseSchema, signal);
    },
  };
}

export type SettingsClient = ReturnType<typeof createSettingsClient>;
