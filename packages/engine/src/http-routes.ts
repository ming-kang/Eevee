import type { IncomingMessage, ServerResponse } from "node:http";
import type { Schema, Static } from "@earendil-works/pi-schema";
import {
  AnswerInboxRequestSchema,
  BuiltinModelMatchRequestSchema,
  CloseTicketRequestSchema,
  CompactConversationRequestSchema,
  ConfigBundleSchema,
  CreateProjectRequestSchema,
  CreateTicketRequestSchema,
  CreateWebSessionRequestSchema,
  EditTicketRequestSchema,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  ImportProviderModelsRequestSchema,
  LoginInputRequestSchema,
  McpOAuthInputRequestSchema,
  type McpStateResponse,
  ModelProfilesDocumentSchema,
  PatchMcpServerRequestSchema,
  PatchSkillsPolicyRequestSchema,
  PickDirectoryRequestSchema,
  ProbeProviderRequestSchema,
  type ProjectMcpStateResponse,
  PutGlobalMcpConfigRequestSchema,
  PutMcpConfigRequestSchema,
  PutProjectMemoryRequestSchema,
  PutSkillsPolicyRequestSchema,
  ReconnectMcpRequestSchema,
  RefreshModelsRequestSchema,
  SendMessageRequestSchema,
  SendTicketMessageRequestSchema,
  SetApiKeyRequestSchema,
  SmokeTestModelRequestSchema,
  StartLoginRequestSchema,
  StartTicketRequestSchema,
  UpdateProjectRequestSchema,
  UpsertGlobalMcpServerRequestSchema,
  UpsertMcpServerRequestSchema,
  UpsertProviderModelRequestSchema,
  UpsertProviderRequestSchema,
} from "@eevee/protocol";
import { verifyBearerToken } from "./auth.ts";
import { ENGINE_PROTOCOL_VERSION, ENGINE_VERSION } from "./constants.ts";
import { listDirectories } from "./directory-list.ts";
import type { DirectoryPicker } from "./directory-picker.ts";
import type { Engine, ScopedMcpHandle } from "./engine.ts";
import {
  MAX_MESSAGE_BODY_BYTES,
  type PathParamsFor,
  parseEntriesQuery,
  parseExportConfigQuery,
  parseListDirectoriesQuery,
  parseListTasksQuery,
  parseMemorySearchQuery,
  parseModelsQuery,
  parseProjectFilesQuery,
  parseReadTaskQuery,
  parseStreamTaskQuery,
  parseWindowParams,
  prefixedRoute,
  type Route,
  readBody,
  readOptionalBody,
  readOptionalJsonBody,
  route,
  sendApiError,
  sendJson,
} from "./http-io.ts";
import type { SseStreamHandlers } from "./http-sse.ts";
import { isSameOriginRequest, type WebAuthManager } from "./web-auth.ts";

async function withDisconnectSignal(
  req: IncomingMessage,
  run: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  const disconnect = () => {
    if (req.aborted || req.socket.destroyed) controller.abort(new Error("Client disconnected"));
  };
  req.on("close", disconnect);
  try {
    await run(controller.signal);
  } finally {
    req.off("close", disconnect);
  }
}

type ScopedMcpPrefix = "/mcp" | "/projects/:projectId/mcp";

function createScopedMcpRoutes<
  TState extends McpStateResponse | ProjectMcpStateResponse,
  TPutInput extends Static<typeof PutMcpConfigRequestSchema>,
  TUpsertInput extends Static<typeof UpsertMcpServerRequestSchema>,
>(
  prefix: ScopedMcpPrefix,
  schemas: {
    readonly putConfig: Schema<TPutInput>;
    readonly putConfigLabel: string;
    readonly upsertServer: Schema<TUpsertInput>;
    readonly upsertServerLabel: string;
  },
  getHandle: (projectId?: string) => ScopedMcpHandle<TState, TPutInput, TUpsertInput>,
  streams: SseStreamHandlers,
): readonly Route[] {
  const mcpRoute = <Suffix extends string>(
    method: string,
    suffix: Suffix,
    handle: (ctx: {
      readonly req: IncomingMessage;
      readonly res: ServerResponse;
      readonly params: PathParamsFor<`${ScopedMcpPrefix}${Suffix}`>;
    }) => Promise<void> | void,
  ): Route => prefixedRoute<ScopedMcpPrefix, Suffix>(method, prefix, suffix, handle);

  return [
    mcpRoute("GET", "", ({ res, params }) => {
      sendJson(res, 200, getHandle(params.projectId).getState());
    }),
    mcpRoute("PUT", "", async ({ req, res, params }) => {
      const input = await readBody(req, schemas.putConfig, schemas.putConfigLabel);
      sendJson(res, 200, await getHandle(params.projectId).putConfig(input));
    }),
    mcpRoute("POST", "/reconnect", async ({ req, res, params }) => {
      const input = await readOptionalBody(req, ReconnectMcpRequestSchema, "ReconnectMcpRequest");
      sendJson(res, 200, await getHandle(params.projectId).reconnect(input));
    }),
    mcpRoute("PUT", "/servers/:serverName", async ({ req, res, params }) => {
      const input = await readBody(req, schemas.upsertServer, schemas.upsertServerLabel);
      sendJson(res, 200, await getHandle(params.projectId).upsertServer(params.serverName, input));
    }),
    mcpRoute("PATCH", "/servers/:serverName", async ({ req, res, params }) => {
      const input = await readBody(req, PatchMcpServerRequestSchema, "PatchMcpServerRequest");
      sendJson(res, 200, await getHandle(params.projectId).patchServer(params.serverName, input));
    }),
    mcpRoute("DELETE", "/servers/:serverName", async ({ res, params }) => {
      sendJson(res, 200, await getHandle(params.projectId).deleteServer(params.serverName));
    }),
    mcpRoute("GET", "/servers/:serverName/logs", ({ res, params }) => {
      sendJson(res, 200, getHandle(params.projectId).getLogs(params.serverName));
    }),
    mcpRoute("POST", "/servers/:serverName/oauth/login", async ({ req, res, params }) => {
      await readOptionalJsonBody(req);
      sendJson(res, 201, await getHandle(params.projectId).startOAuth(params.serverName));
    }),
    mcpRoute(
      "GET",
      "/servers/:serverName/oauth/login/:sessionId/stream",
      ({ req, res, params }) => {
        streams.handleMcpOAuthStream(
          req,
          res,
          params.serverName,
          params.sessionId,
          params.projectId,
        );
      },
    ),
    mcpRoute(
      "POST",
      "/servers/:serverName/oauth/login/:sessionId/input",
      async ({ req, res, params }) => {
        const input = await readBody(req, McpOAuthInputRequestSchema, "McpOAuthInputRequest");
        sendJson(
          res,
          200,
          getHandle(params.projectId).submitOAuthInput(params.serverName, params.sessionId, input),
        );
      },
    ),
    mcpRoute(
      "POST",
      "/servers/:serverName/oauth/login/:sessionId/cancel",
      async ({ req, res, params }) => {
        await readOptionalJsonBody(req);
        sendJson(
          res,
          200,
          getHandle(params.projectId).cancelOAuth(params.serverName, params.sessionId),
        );
      },
    ),
    mcpRoute("DELETE", "/servers/:serverName/oauth", async ({ res, params }) => {
      sendJson(res, 200, await getHandle(params.projectId).logoutOAuth(params.serverName));
    }),
  ];
}

export type EngineRoutesOptions = {
  readonly streams: SseStreamHandlers;
  readonly webAuth: WebAuthManager;
  readonly directoryPicker: DirectoryPicker;
  readonly token: string;
  readonly getBoundPort: () => number;
  readonly isAuthenticated: (req: IncomingMessage) => boolean;
};

export function createEngineRoutes(engine: Engine, options: EngineRoutesOptions): readonly Route[] {
  const { streams } = options;
  const { providers, settings, skills, projects } = engine;

  const publicAuthRoutes: readonly Route[] = [
    route(
      "GET",
      "/auth/session",
      ({ req, res }) => {
        sendJson(res, 200, { authenticated: options.isAuthenticated(req) });
      },
      { public: true },
    ),
    route(
      "POST",
      "/auth/session",
      async ({ req, res }) => {
        if (!isSameOriginRequest(req, options.getBoundPort())) {
          sendApiError(res, 403, {
            code: "csrf_rejected",
            message: "Cross-origin request rejected",
          });
          return;
        }
        const input = await readBody(req, CreateWebSessionRequestSchema, "CreateWebSessionRequest");
        const valid =
          (input.ticket !== undefined && options.webAuth.redeemTicket(input.ticket)) ||
          (input.token !== undefined && verifyBearerToken(`Bearer ${input.token}`, options.token));
        if (!valid) {
          sendApiError(res, 401, {
            code: "unauthorized",
            message: "Invalid token or login ticket",
          });
          return;
        }
        const session = options.webAuth.createSession();
        sendJson(res, 200, { authenticated: true }, { "Set-Cookie": session.cookieHeader });
      },
      { public: true },
    ),
    route(
      "POST",
      "/auth/logout",
      async ({ req, res }) => {
        if (!isSameOriginRequest(req, options.getBoundPort())) {
          sendApiError(res, 403, {
            code: "csrf_rejected",
            message: "Cross-origin request rejected",
          });
          return;
        }
        await readOptionalJsonBody(req);
        options.webAuth.revokeCookieHeader(req.headers.cookie);
        sendJson(res, 200, { ok: true }, { "Set-Cookie": options.webAuth.clearCookieHeader() });
      },
      { public: true },
    ),
  ];

  const systemRoutes: readonly Route[] = [
    route("GET", "/health", ({ res }) => {
      sendJson(res, 200, {
        ok: true,
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        engineVersion: ENGINE_VERSION,
        pid: process.pid,
      });
    }),
    route("GET", "/ready", async ({ res }) => {
      sendJson(res, 200, await engine.ready());
    }),
    route("POST", "/auth/web-ticket", async ({ req, res }) => {
      await readOptionalJsonBody(req);
      sendJson(res, 201, options.webAuth.issueTicket());
    }),
    route("POST", "/fs/pick-directory", async ({ req, res }) => {
      await withDisconnectSignal(req, async (signal) => {
        const input = await readOptionalBody(
          req,
          PickDirectoryRequestSchema,
          "PickDirectoryRequest",
        );
        sendJson(res, 200, await options.directoryPicker.pick(input, signal));
      });
    }),
    route("GET", "/fs/directories", async ({ res, url }) => {
      const query = parseListDirectoriesQuery(url);
      const recentWorkspaces = projects.list().flatMap((project) => project.workspaces);
      sendJson(res, 200, await listDirectories({ ...query, recentWorkspaces }));
    }),
  ];

  const providerRoutes: readonly Route[] = [
    route("GET", "/providers", async ({ res }) => {
      sendJson(res, 200, await providers.list());
    }),
    route("GET", "/providers/catalog", async ({ res }) => {
      sendJson(res, 200, await providers.catalog());
    }),
    route("POST", "/providers/probe", async ({ req, res }) => {
      await withDisconnectSignal(req, async (signal) => {
        const input = await readBody(req, ProbeProviderRequestSchema, "ProbeProviderRequest");
        sendJson(res, 200, await providers.probeDraft(input, signal));
      });
    }),
    route("POST", "/providers", async ({ req, res }) => {
      const input = await readBody(req, UpsertProviderRequestSchema, "UpsertProviderRequest");
      sendJson(res, 201, await providers.create(input));
    }),
    route("GET", "/providers/:providerId", async ({ res, params }) => {
      sendJson(res, 200, await providers.detail(params.providerId));
    }),
    route("PATCH", "/providers/:providerId", async ({ req, res, params }) => {
      const input = await readBody(req, UpsertProviderRequestSchema, "UpsertProviderRequest");
      sendJson(res, 200, await providers.update(params.providerId, input));
    }),
    route("DELETE", "/providers/:providerId", async ({ res, params }) => {
      sendJson(res, 200, await providers.delete(params.providerId));
    }),
    route("POST", "/providers/:providerId/models", async ({ req, res, params }) => {
      const input = await readBody(
        req,
        UpsertProviderModelRequestSchema,
        "UpsertProviderModelRequest",
      );
      sendJson(res, 201, await providers.createModel(params.providerId, input));
    }),
    route("POST", "/providers/:providerId/models/import", async ({ req, res, params }) => {
      const input = await readBody(
        req,
        ImportProviderModelsRequestSchema,
        "ImportProviderModelsRequest",
      );
      sendJson(res, 200, await providers.importModels(params.providerId, input));
    }),
    route("PATCH", "/providers/:providerId/models/:modelId", async ({ req, res, params }) => {
      const input = await readBody(
        req,
        UpsertProviderModelRequestSchema,
        "UpsertProviderModelRequest",
      );
      sendJson(res, 200, await providers.updateModel(params.providerId, params.modelId, input));
    }),
    route("DELETE", "/providers/:providerId/models/:modelId", async ({ res, params }) => {
      sendJson(res, 200, await providers.deleteModel(params.providerId, params.modelId));
    }),
    route("POST", "/providers/:providerId/probe", async ({ req, res, params }) => {
      await withDisconnectSignal(req, async (signal) => {
        const input = await readOptionalBody(
          req,
          ProbeProviderRequestSchema,
          "ProbeProviderRequest",
        );
        sendJson(res, 200, await providers.probe(params.providerId, input, signal));
      });
    }),
    route(
      "POST",
      "/providers/:providerId/models/:modelId/builtin-match",
      async ({ req, res, params }) => {
        const input = await readOptionalBody(
          req,
          BuiltinModelMatchRequestSchema,
          "BuiltinModelMatchRequest",
        );
        sendJson(
          res,
          200,
          await providers.matchBuiltinModel(params.providerId, params.modelId, input),
        );
      },
    ),
    route("POST", "/providers/:providerId/models/:modelId/test", async ({ req, res, params }) => {
      await withDisconnectSignal(req, async (signal) => {
        const input = await readOptionalBody(
          req,
          SmokeTestModelRequestSchema,
          "SmokeTestModelRequest",
        );
        sendJson(
          res,
          200,
          await providers.testModel(params.providerId, params.modelId, input, signal),
        );
      });
    }),
    route("PUT", "/providers/:providerId/auth/api-key", async ({ req, res, params }) => {
      const input = await readBody(req, SetApiKeyRequestSchema, "SetApiKeyRequest");
      sendJson(res, 200, await providers.setApiKey(params.providerId, input));
    }),
    route("DELETE", "/providers/:providerId/auth", async ({ res, params }) => {
      sendJson(res, 200, await providers.logout(params.providerId));
    }),
    route("POST", "/providers/:providerId/auth/login", async ({ req, res, params }) => {
      const input = await readBody(req, StartLoginRequestSchema, "StartLoginRequest");
      sendJson(res, 201, await providers.startLogin(params.providerId, input));
    }),
    route("GET", "/providers/:providerId/auth/login/:sessionId/stream", ({ req, res, params }) => {
      streams.handleLoginStream(req, res, params.providerId, params.sessionId);
    }),
    route(
      "POST",
      "/providers/:providerId/auth/login/:sessionId/input",
      async ({ req, res, params }) => {
        const input = await readBody(req, LoginInputRequestSchema, "LoginInputRequest");
        sendJson(res, 200, providers.submitLoginInput(params.providerId, params.sessionId, input));
      },
    ),
    route(
      "POST",
      "/providers/:providerId/auth/login/:sessionId/cancel",
      async ({ req, res, params }) => {
        await readOptionalJsonBody(req);
        sendJson(res, 200, providers.cancelLogin(params.providerId, params.sessionId));
      },
    ),
  ];

  const modelRoutes: readonly Route[] = [
    route("GET", "/models", async ({ res, url }) => {
      sendJson(res, 200, await providers.listModels(parseModelsQuery(url)));
    }),
    route("POST", "/models/refresh", async ({ req, res }) => {
      const input = await readOptionalBody(req, RefreshModelsRequestSchema, "RefreshModelsRequest");
      sendJson(res, 200, await providers.refreshModels(input));
    }),
    route("POST", "/models/reload", async ({ req, res }) => {
      await readOptionalJsonBody(req);
      sendJson(res, 200, await providers.reloadModels());
    }),
    route("GET", "/models/profiles", ({ res }) => {
      sendJson(res, 200, settings.getModelProfiles());
    }),
    route("PUT", "/models/profiles", async ({ req, res }) => {
      const input = await readBody(req, ModelProfilesDocumentSchema, "ModelProfilesDocument");
      sendJson(res, 200, await settings.putModelProfiles(input));
    }),
  ];

  const skillsRoutes: readonly Route[] = [
    route("GET", "/skills", async ({ res }) => {
      sendJson(res, 200, await skills.list());
    }),
    route("PUT", "/skills/policy", async ({ req, res }) => {
      const input = await readBody(req, PutSkillsPolicyRequestSchema, "PutSkillsPolicyRequest");
      sendJson(res, 200, await skills.putPolicy(input));
    }),
    route("PATCH", "/skills/policy", async ({ req, res }) => {
      const input = await readBody(req, PatchSkillsPolicyRequestSchema, "PatchSkillsPolicyRequest");
      sendJson(res, 200, await skills.patchPolicy(input));
    }),
  ];

  const mcpRoutes = createScopedMcpRoutes(
    "/mcp",
    {
      putConfig: PutGlobalMcpConfigRequestSchema,
      putConfigLabel: "PutGlobalMcpConfigRequest",
      upsertServer: UpsertGlobalMcpServerRequestSchema,
      upsertServerLabel: "UpsertGlobalMcpServerRequest",
    },
    () => engine.mcp(),
    streams,
  );

  const settingsRoutes: readonly Route[] = [
    route("GET", "/settings", ({ res }) => {
      sendJson(res, 200, settings.get());
    }),
    route("PATCH", "/settings", async ({ req, res }) => {
      const input = await readBody(req, EngineSettingsPatchSchema, "EngineSettingsPatch");
      sendJson(res, 200, await settings.patch(input));
    }),
    route("PUT", "/settings", async ({ req, res }) => {
      const input = await readBody(req, EngineSettingsSchema, "EngineSettings");
      sendJson(res, 200, await settings.put(input));
    }),
    route("GET", "/config/export", async ({ res, url }) => {
      sendJson(res, 200, await settings.exportConfig(parseExportConfigQuery(url)));
    }),
    route("POST", "/config/import", async ({ req, res }) => {
      const input = await readBody(req, ConfigBundleSchema, "ConfigBundle");
      sendJson(res, 200, await settings.importConfig(input));
    }),
    route("GET", "/system/diagnostics", async ({ res }) => {
      sendJson(res, 200, await engine.diagnostics());
    }),
  ];

  const projectRoutes: readonly Route[] = [
    route("GET", "/projects/summary/stream", async ({ req, res }) => {
      await streams.handleProjectSummariesStream(req, res);
    }),
    route("GET", "/projects", ({ res }) => {
      sendJson(res, 200, { projects: projects.list() });
    }),
    route("POST", "/projects", async ({ req, res }) => {
      const input = await readBody(req, CreateProjectRequestSchema, "CreateProjectRequest");
      sendJson(res, 201, { project: await projects.create(input) });
    }),
    route("GET", "/projects/:projectId", ({ res, params }) => {
      sendJson(res, 200, { project: projects.get(params.projectId) });
    }),
    route("PATCH", "/projects/:projectId", async ({ req, res, params }) => {
      const input = await readBody(req, UpdateProjectRequestSchema, "UpdateProjectRequest");
      sendJson(res, 200, await projects.update(params.projectId, input));
    }),
    route("DELETE", "/projects/:projectId", async ({ res, params }) => {
      sendJson(res, 200, await projects.delete(params.projectId));
    }),
    route("GET", "/projects/:projectId/state", async ({ res, params }) => {
      sendJson(res, 200, await projects.getState(params.projectId));
    }),
    route("GET", "/projects/:projectId/state/stream", async ({ req, res, params }) => {
      await streams.handleProjectStateStream(req, res, params.projectId);
    }),
    route("GET", "/projects/:projectId/memory", ({ res, params }) => {
      sendJson(res, 200, projects.getMemory(params.projectId));
    }),
    route("PUT", "/projects/:projectId/memory", async ({ req, res, params }) => {
      const input = await readBody(req, PutProjectMemoryRequestSchema, "PutProjectMemoryRequest");
      sendJson(res, 200, projects.putMemory(params.projectId, input));
    }),
    route("GET", "/projects/:projectId/memory/forest", async ({ res, params }) => {
      sendJson(res, 200, await projects.getMemoryForest(params.projectId));
    }),
    route("GET", "/projects/:projectId/memory/spans/:span", async ({ res, params }) => {
      sendJson(res, 200, await projects.getMemorySpan(params.projectId, params.span));
    }),
    route("GET", "/projects/:projectId/memory/search", async ({ res, url, params }) => {
      const { q, before, limit } = parseMemorySearchQuery(url);
      sendJson(
        res,
        200,
        await projects.searchMemory(params.projectId, q, {
          ...(before === undefined ? {} : { before }),
          ...(limit === undefined ? {} : { limit }),
        }),
      );
    }),
    route("GET", "/projects/:projectId/usage", async ({ res, params }) => {
      sendJson(res, 200, await projects.getUsage(params.projectId));
    }),
    route("GET", "/projects/:projectId/files", async ({ res, url, params }) => {
      const query = parseProjectFilesQuery(url);
      sendJson(res, 200, await projects.listFiles(params.projectId, query));
    }),
    route("GET", "/projects/:projectId/tasks", async ({ res, url, params }) => {
      const query = parseListTasksQuery(url);
      sendJson(res, 200, await projects.listProjectTasks(params.projectId, query));
    }),
    route("GET", "/projects/:projectId/skills", async ({ res, params }) => {
      sendJson(res, 200, await skills.list(params.projectId));
    }),
    route("PUT", "/projects/:projectId/skills/policy", async ({ req, res, params }) => {
      const input = await readBody(req, PutSkillsPolicyRequestSchema, "PutSkillsPolicyRequest");
      sendJson(res, 200, await skills.putPolicy(input, params.projectId));
    }),
    route("PATCH", "/projects/:projectId/skills/policy", async ({ req, res, params }) => {
      const input = await readBody(req, PatchSkillsPolicyRequestSchema, "PatchSkillsPolicyRequest");
      sendJson(res, 200, await skills.patchPolicy(input, params.projectId));
    }),
    ...createScopedMcpRoutes(
      "/projects/:projectId/mcp",
      {
        putConfig: PutMcpConfigRequestSchema,
        putConfigLabel: "PutMcpConfigRequest",
        upsertServer: UpsertMcpServerRequestSchema,
        upsertServerLabel: "UpsertMcpServerRequest",
      },
      (projectId) => engine.mcp(projectId ?? ""),
      streams,
    ),
  ];

  const routerRoutes: readonly Route[] = [
    route("POST", "/projects/:projectId/router/messages", async ({ req, res, params }) => {
      const input = await readBody(
        req,
        SendMessageRequestSchema,
        "SendMessageRequest",
        MAX_MESSAGE_BODY_BYTES,
      );
      sendJson(res, 202, await projects.sendRouterMessage(params.projectId, input));
    }),
    route("POST", "/projects/:projectId/router/pause", async ({ res, params }) => {
      sendJson(res, 200, await projects.pauseRouter(params.projectId));
    }),
    route("POST", "/projects/:projectId/router/retry", async ({ res, params }) => {
      sendJson(res, 202, await projects.retryRouter(params.projectId));
    }),
    route("POST", "/projects/:projectId/router/compact", async ({ req, res, params }) => {
      const input = await readOptionalBody(
        req,
        CompactConversationRequestSchema,
        "CompactConversationRequest",
      );
      sendJson(res, 202, await projects.compactRouter(params.projectId, input));
    }),
    route("GET", "/projects/:projectId/router/entries", async ({ res, url, params }) => {
      const query = parseEntriesQuery(url);
      sendJson(res, 200, await projects.listRouterEntries(params.projectId, query));
    }),
    route("GET", "/projects/:projectId/router/stream", async ({ req, res, url, params }) => {
      const window = parseWindowParams(url, req);
      await streams.handleRouterStream(req, res, params.projectId, window);
    }),
  ];

  const ticketRoutes: readonly Route[] = [
    route("POST", "/projects/:projectId/tickets", async ({ req, res, params }) => {
      const input = await readBody(req, CreateTicketRequestSchema, "CreateTicketRequest");
      sendJson(res, 201, await projects.createTicket(params.projectId, input));
    }),
    route("PATCH", "/projects/:projectId/tickets/:ticketId", async ({ req, res, params }) => {
      const input = await readBody(req, EditTicketRequestSchema, "EditTicketRequest");
      sendJson(res, 200, await projects.editTicket(params.projectId, params.ticketId, input));
    }),
    route("DELETE", "/projects/:projectId/tickets/:ticketId", async ({ res, params }) => {
      sendJson(res, 200, await projects.deleteTicket(params.projectId, params.ticketId));
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/start", async ({ req, res, params }) => {
      const input = await readOptionalBody(req, StartTicketRequestSchema, "StartTicketRequest");
      sendJson(res, 200, await projects.startTicket(params.projectId, params.ticketId, input));
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/send", async ({ req, res, params }) => {
      const input = await readBody(
        req,
        SendTicketMessageRequestSchema,
        "SendTicketMessageRequest",
        MAX_MESSAGE_BODY_BYTES,
      );
      sendJson(
        res,
        200,
        await projects.sendTicketMessage(params.projectId, params.ticketId, input),
      );
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/pause", async ({ res, params }) => {
      sendJson(res, 200, await projects.pauseTicket(params.projectId, params.ticketId));
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/retry", async ({ res, params }) => {
      sendJson(res, 200, await projects.retryTicket(params.projectId, params.ticketId));
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/accept", async ({ req, res, params }) => {
      const input = await readOptionalBody(req, CloseTicketRequestSchema, "CloseTicketRequest");
      sendJson(res, 200, await projects.acceptTicket(params.projectId, params.ticketId, input));
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/cancel", async ({ req, res, params }) => {
      const input = await readOptionalBody(req, CloseTicketRequestSchema, "CloseTicketRequest");
      sendJson(res, 200, await projects.cancelTicket(params.projectId, params.ticketId, input));
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/fork", async ({ res, params }) => {
      sendJson(res, 201, await projects.forkTicket(params.projectId, params.ticketId));
    }),
    route(
      "POST",
      "/projects/:projectId/tickets/:ticketId/compact",
      async ({ req, res, params }) => {
        const input = await readOptionalBody(
          req,
          CompactConversationRequestSchema,
          "CompactConversationRequest",
        );
        sendJson(res, 202, await projects.compactTicket(params.projectId, params.ticketId, input));
      },
    ),
    route("GET", "/projects/:projectId/tickets/:ticketId/entries", async ({ res, url, params }) => {
      const query = parseEntriesQuery(url);
      sendJson(
        res,
        200,
        await projects.listTicketEntries(params.projectId, params.ticketId, query),
      );
    }),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/stream",
      async ({ req, res, url, params }) => {
        const window = parseWindowParams(url, req);
        await streams.handleTicketStream(req, res, params.projectId, params.ticketId, window);
      },
    ),
    route("GET", "/projects/:projectId/tickets/:ticketId/tasks", async ({ res, url, params }) => {
      const query = parseListTasksQuery(url);
      sendJson(res, 200, await projects.listTicketTasks(params.projectId, params.ticketId, query));
    }),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/tasks/:taskId",
      async ({ res, url, params }) => {
        const query = parseReadTaskQuery(url);
        sendJson(
          res,
          200,
          await projects.readTicketTask(params.projectId, params.ticketId, params.taskId, query),
        );
      },
    ),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/tasks/:taskId/stream",
      async ({ req, res, url, params }) => {
        const query = parseStreamTaskQuery(url);
        await streams.handleTaskStream(
          req,
          res,
          params.projectId,
          params.ticketId,
          params.taskId,
          query,
        );
      },
    ),
    route(
      "POST",
      "/projects/:projectId/tickets/:ticketId/tasks/:taskId/kill",
      async ({ res, params }) => {
        sendJson(
          res,
          200,
          await projects.killTicketTask(params.projectId, params.ticketId, params.taskId),
        );
      },
    ),
  ];

  const inboxRoutes: readonly Route[] = [
    route("POST", "/projects/:projectId/inbox/:inboxId/answer", async ({ req, res, params }) => {
      const input = await readBody(req, AnswerInboxRequestSchema, "AnswerInboxRequest");
      sendJson(res, 200, await projects.answerInbox(params.projectId, params.inboxId, input));
    }),
    route("POST", "/projects/:projectId/inbox/:inboxId/dismiss", async ({ res, params }) => {
      sendJson(res, 200, await projects.dismissInbox(params.projectId, params.inboxId));
    }),
  ];

  return [
    ...publicAuthRoutes,
    ...systemRoutes,
    ...providerRoutes,
    ...modelRoutes,
    ...skillsRoutes,
    ...mcpRoutes,
    ...settingsRoutes,
    ...projectRoutes,
    ...routerRoutes,
    ...ticketRoutes,
    ...inboxRoutes,
  ];
}
