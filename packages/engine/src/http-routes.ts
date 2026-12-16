import type { IncomingMessage, ServerResponse } from "node:http";
import type { Schema, Static } from "@earendil-works/pi-schema";
import {
  AnswerInboxRequestSchema,
  BuiltinModelMatchRequestSchema,
  CompactConversationRequestSchema,
  CreateDirectoryRequestSchema,
  CreateProjectRequestSchema,
  CreateTicketRequestSchema,
  DeleteRequestSchema,
  EditTodayRequestSchema,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  ImportProviderModelsRequestSchema,
  LoginInputRequestSchema,
  MAX_PREVIEW_BYTES,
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
  parseConfigBackup,
  ReconnectMcpRequestSchema,
  RefreshModelsRequestSchema,
  SendMessageRequestSchema,
  SendTicketRequestSchema,
  SetApiKeyRequestSchema,
  SmokeTestModelRequestSchema,
  StartLoginRequestSchema,
  UpdateProjectRequestSchema,
  UpdateTicketRequestSchema,
  UpsertGlobalMcpServerRequestSchema,
  UpsertMcpServerRequestSchema,
  UpsertProviderModelRequestSchema,
  UpsertProviderRequestSchema,
  WithdrawRouterInputRequestSchema,
} from "@eevee/protocol";
import { ENGINE_PROTOCOL_VERSION, ENGINE_VERSION } from "./constants.ts";
import { createDirectory, listDirectories } from "./directory-list.ts";
import type { DirectoryPicker } from "./directory-picker.ts";
import type { Engine, ScopedMcpHandle } from "./engine.ts";
import { EngineError } from "./engine-error.ts";
import {
  MAX_MESSAGE_BODY_BYTES,
  type PathParamsFor,
  parseEntriesQuery,
  parseExportConfigQuery,
  parseListDirectoriesQuery,
  parseListTasksQuery,
  parseModelsQuery,
  parseProjectEventsAfter,
  parseProjectFilesQuery,
  parseProjectFileTreeQuery,
  parseReadTaskQuery,
  parseStreamTaskQuery,
  parseTicketAcceptancesQuery,
  parseTicketDetailQuery,
  parseTicketEventsQuery,
  parseTicketResultsQuery,
  parseWindowParams,
  prefixedRoute,
  type Route,
  readBody,
  readJsonBody,
  readOptionalBody,
  readOptionalJsonBody,
  readUtf8Body,
  route,
  sendJson,
} from "./http-io.ts";
import type { SseStreamHandlers } from "./http-sse.ts";
import { getProjectGitStatus, getWorkspaceGitDiff } from "./workspace-git.ts";
import {
  serveWorkspaceFile,
  workspaceServeCapability,
  writeWorkspaceFile,
} from "./workspace-preview.ts";

function revisionHeaders(revision: number): Record<string, string> {
  return { ETag: `"r${revision}"` };
}

function expectedRevisionFrom(
  req: IncomingMessage,
  bodyRevision: number | undefined,
): number | undefined {
  const header = req.headers["if-match"]?.trim();
  if (header === undefined || header === "*") return bodyRevision;
  const match = /^(?:W\/)?"r([1-9][0-9]{0,15})"$/.exec(header);
  const revision = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(revision)) {
    throw new EngineError(400, "invalid_request", 'If-Match must be an ETag like "r3"');
  }
  if (bodyRevision !== undefined && bodyRevision !== revision) {
    throw new EngineError(400, "invalid_request", "If-Match and expectedRevision disagree");
  }
  return revision;
}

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
    mcpRoute("POST", "/servers/:serverName/auth/login", async ({ req, res, params }) => {
      const input = await readOptionalBody(req, StartLoginRequestSchema, "StartLoginRequest");
      if (input?.type === "api_key")
        throw new EngineError(400, "auth_unsupported", "MCP sign-in requires OAuth");
      sendJson(res, 201, await getHandle(params.projectId).startLogin(params.serverName));
    }),
    mcpRoute("GET", "/servers/:serverName/auth/login/:sessionId/stream", ({ req, res, params }) => {
      streams.handleLoginStream(req, res, params.serverName, params.sessionId, (onFrame) =>
        getHandle(params.projectId).subscribeLogin(params.serverName, params.sessionId, onFrame),
      );
    }),
    mcpRoute(
      "POST",
      "/servers/:serverName/auth/login/:sessionId/input",
      async ({ req, res, params }) => {
        const input = await readBody(req, LoginInputRequestSchema, "LoginInputRequest");
        sendJson(
          res,
          200,
          getHandle(params.projectId).submitLoginInput(params.serverName, params.sessionId, input),
        );
      },
    ),
    mcpRoute("POST", "/servers/:serverName/auth/login/:sessionId/cancel", ({ res, params }) => {
      sendJson(
        res,
        200,
        getHandle(params.projectId).cancelLogin(params.serverName, params.sessionId),
      );
    }),
    mcpRoute("DELETE", "/servers/:serverName/auth", async ({ res, params }) => {
      sendJson(res, 200, await getHandle(params.projectId).logout(params.serverName));
    }),
  ];
}

export type EngineRoutesOptions = {
  readonly streams: SseStreamHandlers;
  readonly directoryPicker: DirectoryPicker;
};

export function createEngineRoutes(engine: Engine, options: EngineRoutesOptions): readonly Route[] {
  const { streams } = options;
  const { providers, settings, skills, projects } = engine;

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
      const recentWorkspaces = [...projects.list()]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .flatMap((project) => project.workspaces);
      sendJson(res, 200, await listDirectories({ ...query, recentWorkspaces }));
    }),
    route("POST", "/fs/directories", async ({ req, res }) => {
      const input = await readBody(req, CreateDirectoryRequestSchema, "CreateDirectoryRequest");
      sendJson(res, 201, await createDirectory(input));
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
      const input = parseConfigBackup(await readJsonBody(req));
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
    route("GET", "/projects/:projectId/events", async ({ req, res, url, params }) => {
      const header = req.headers["last-event-id"];
      const after = parseProjectEventsAfter(url, typeof header === "string" ? header : undefined);
      await streams.handleProjectEventsStream(req, res, params.projectId, after);
    }),
    route("GET", "/projects/:projectId/memory", ({ res, params }) => {
      sendJson(res, 200, projects.getMemory(params.projectId));
    }),
    route("PUT", "/projects/:projectId/memory", async ({ req, res, params }) => {
      const input = await readBody(req, PutProjectMemoryRequestSchema, "PutProjectMemoryRequest");
      sendJson(res, 200, projects.putMemory(params.projectId, input));
    }),
    route("GET", "/projects/:projectId/usage", async ({ res, params }) => {
      sendJson(res, 200, await projects.getUsage(params.projectId));
    }),
    route("GET", "/projects/:projectId/usage/daily", async ({ res, params }) => {
      sendJson(res, 200, await projects.getDailyUsage(params.projectId));
    }),
    route("GET", "/projects/:projectId/usage/tickets", async ({ res, params }) => {
      sendJson(res, 200, await projects.getTicketUsage(params.projectId));
    }),
    route("GET", "/projects/:projectId/files/git-status", async ({ res, params }) => {
      sendJson(res, 200, await getProjectGitStatus(projects.get(params.projectId).workspaces));
    }),
    route("GET", "/projects/:projectId/files/git-diff", async ({ res, url, params }) => {
      sendJson(
        res,
        200,
        await getWorkspaceGitDiff(
          projects.get(params.projectId).workspaces,
          url.searchParams.get("workspace"),
          url.searchParams.get("relPath"),
        ),
      );
    }),
    route("GET", "/projects/:projectId/blobs/:blobId", async ({ res, params }) => {
      const blob = await projects.readBlob(params.projectId, params.blobId);
      res.writeHead(200, {
        "Content-Type": blob.mimeType,
        "Content-Length": String(blob.data.length),
        "Cache-Control": "private, max-age=31536000, immutable",
        ETag: `"${params.blobId}"`,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      res.end(blob.data);
    }),
    route("GET", "/projects/:projectId/files/raw", async ({ res, url, params }) => {
      await serveWorkspaceFile(
        res,
        projects.get(params.projectId).workspaces,
        url.searchParams.get("workspace"),
        url.searchParams.get("relPath"),
      );
    }),
    route("PUT", "/projects/:projectId/files/raw", async ({ req, res, url, params }) => {
      const workspaces = projects.get(params.projectId).workspaces;
      const body = await readUtf8Body(req, MAX_PREVIEW_BYTES);
      sendJson(
        res,
        200,
        await writeWorkspaceFile(workspaces, url.searchParams, body, req.headers["if-match"]),
      );
    }),
    route(
      "GET",
      "/projects/:projectId/files/serve/:workspace/*filePath",
      async ({ req, res, params }) => {
        const { projectId, workspace, filePath } = params;
        const workspaces = projects.get(projectId).workspaces;
        const root = /^\d+$/.test(workspace) ? workspaces[Number(workspace)] : undefined;
        if (root === undefined)
          throw new EngineError(400, "invalid_workspace", "Unknown workspace index");
        const capability = workspaceServeCapability(projectId, workspace, root);
        const authorized = filePath.startsWith(`${capability}/`);
        const fetchSite = req.headers["sec-fetch-site"];
        const crossSite =
          req.headers.origin === "null" || fetchSite === "cross-site" || fetchSite === "same-site";
        const scope = `http://${req.headers.host}/api/projects/${encodeURIComponent(projectId)}/files/serve/${workspace}/${capability}/`;
        await serveWorkspaceFile(
          res,
          workspaces,
          workspace,
          authorized ? filePath.slice(capability.length + 1) : filePath,
          {
            scope,
            authorized,
            crossSite,
          },
        );
      },
    ),
    route("GET", "/projects/:projectId/files/tree", async ({ res, url, params }) => {
      const query = parseProjectFileTreeQuery(url);
      sendJson(res, 200, await projects.listFileTree(params.projectId, query));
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
    route("GET", "/projects/:projectId/router/prompt-templates", async ({ res, params }) => {
      sendJson(res, 200, await projects.listPromptTemplates(params.projectId));
    }),
    route("POST", "/projects/:projectId/router/messages", async ({ req, res, params }) => {
      const input = await readBody(
        req,
        SendMessageRequestSchema,
        "SendMessageRequest",
        MAX_MESSAGE_BODY_BYTES,
      );
      const result = await projects.sendRouterMessage(params.projectId, input);
      sendJson(res, result.deduplicated ? 200 : 202, result);
    }),
    route("POST", "/projects/:projectId/router/pause", async ({ res, params, url }) => {
      sendJson(
        res,
        200,
        await (url.searchParams.get("restore") === "true"
          ? projects.restoreRouterInputs(params.projectId)
          : projects.pauseRouter(params.projectId)),
      );
    }),
    route("POST", "/projects/:projectId/router/queue/withdraw", async ({ req, res, params }) => {
      const { id } = await readBody(
        req,
        WithdrawRouterInputRequestSchema,
        "WithdrawRouterInputRequest",
      );
      sendJson(res, 200, await projects.restoreRouterInputs(params.projectId, id));
    }),
    ...(
      [
        "/projects/:projectId/router/retry",
        "/projects/:projectId/conversations/router/retry",
      ] as const
    ).map((path) =>
      route("POST", path, async ({ res, params }) => {
        sendJson(res, 202, await projects.retryRouter(params.projectId));
      }),
    ),
    ...(
      [
        "/projects/:projectId/router/compact",
        "/projects/:projectId/conversations/router/compact",
      ] as const
    ).map((path) =>
      route("POST", path, async ({ req, res, params }) => {
        const input = await readOptionalBody(
          req,
          CompactConversationRequestSchema,
          "CompactConversationRequest",
        );
        sendJson(res, 202, await projects.compactRouter(params.projectId, input));
      }),
    ),
    route("GET", "/projects/:projectId/router/entries", async ({ res, url, params }) => {
      const query = parseEntriesQuery(url);
      sendJson(res, 200, await projects.listRouterEntries(params.projectId, query));
    }),
    route("GET", "/projects/:projectId/router/stream", async ({ req, res, url, params }) => {
      const window = parseWindowParams(url, req);
      await streams.handleRouterStream(req, res, params.projectId, window);
    }),
  ];

  const todayRoutes: readonly Route[] = [
    route("GET", "/projects/:projectId/today", async ({ res, params }) => {
      sendJson(res, 200, await projects.listToday(params.projectId));
    }),
    route("GET", "/projects/:projectId/today-search", async ({ res, url, params }) => {
      const query = url.searchParams.get("query");
      const todo = url.searchParams.get("todo");
      sendJson(
        res,
        200,
        await projects.searchToday(params.projectId, {
          ...(query === null ? {} : { query }),
          ...(todo === null ? {} : { todo }),
        }),
      );
    }),
    route("GET", "/projects/:projectId/today/:date", async ({ res, params }) => {
      const result = await projects.getToday(params.projectId, params.date);
      sendJson(res, 200, result, revisionHeaders(result.page.revision));
    }),
    route("PATCH", "/projects/:projectId/today/:date", async ({ req, res, params }) => {
      const input = await readBody(req, EditTodayRequestSchema, "EditTodayRequest");
      const expectedRevision = expectedRevisionFrom(req, input.expectedRevision);
      const result = await projects.editToday(params.projectId, params.date, {
        ...input,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      });
      sendJson(res, 200, result, revisionHeaders(result.page.revision));
    }),
  ];

  const ticketRoutes: readonly Route[] = [
    route("GET", "/projects/:projectId/tickets", async ({ res, params }) => {
      sendJson(res, 200, await projects.listTickets(params.projectId));
    }),
    route("POST", "/projects/:projectId/tickets", async ({ req, res, params }) => {
      const input = await readBody(req, CreateTicketRequestSchema, "CreateTicketRequest");
      sendJson(res, 201, await projects.createTicket(params.projectId, input));
    }),
    route("GET", "/projects/:projectId/tickets/:ticketId/events", async ({ res, url, params }) => {
      const query = parseTicketEventsQuery(url);
      sendJson(res, 200, await projects.listTicketEvents(params.projectId, params.ticketId, query));
    }),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/acceptances",
      async ({ res, url, params }) => {
        sendJson(
          res,
          200,
          await projects.listTicketAcceptances(
            params.projectId,
            params.ticketId,
            parseTicketAcceptancesQuery(url),
          ),
        );
      },
    ),
    route("GET", "/projects/:projectId/tickets/:ticketId/results", async ({ res, url, params }) => {
      const query = parseTicketResultsQuery(url);
      sendJson(
        res,
        200,
        await projects.listTicketResults(params.projectId, params.ticketId, query),
      );
    }),
    route("GET", "/projects/:projectId/tickets/:ticketId/results/:run", async ({ res, params }) => {
      sendJson(
        res,
        200,
        await projects.getTicketResult(params.projectId, params.ticketId, params.run),
      );
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/seen", async ({ res, params }) => {
      const result = await projects.markTicketSeen(params.projectId, params.ticketId);
      sendJson(res, 200, result, revisionHeaders(result.ticket.revision));
    }),
    route("GET", "/projects/:projectId/tickets/:ticketId", async ({ res, params, url }) => {
      const { includeReport } = parseTicketDetailQuery(url);
      const result = await projects.getTicket(params.projectId, params.ticketId);
      if (includeReport === false) delete result.ticket.report;
      sendJson(res, 200, result, revisionHeaders(result.ticket.revision));
    }),
    route("PATCH", "/projects/:projectId/tickets/:ticketId", async ({ req, res, params }) => {
      const input = await readBody(req, UpdateTicketRequestSchema, "UpdateTicketRequest");
      const expectedRevision = expectedRevisionFrom(req, input.expectedRevision);
      const result = await projects.updateTicket(params.projectId, params.ticketId, {
        ...input,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      });
      sendJson(res, 200, result, revisionHeaders(result.ticket.revision));
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/send", async ({ req, res, params }) => {
      const input = await readBody(
        req,
        SendTicketRequestSchema,
        "SendTicketRequest",
        MAX_MESSAGE_BODY_BYTES,
      );
      sendJson(res, 202, await projects.sendTicket(params.projectId, params.ticketId, input));
    }),
    route(
      "POST",
      "/projects/:projectId/tickets/:ticketId/workers/:conversationId/compact",
      async ({ req, res, params }) => {
        const input = await readOptionalBody(
          req,
          CompactConversationRequestSchema,
          "CompactConversationRequest",
        );
        sendJson(
          res,
          202,
          await projects.compactTicket(
            params.projectId,
            params.ticketId,
            params.conversationId,
            input,
          ),
        );
      },
    ),
    route("DELETE", "/projects/:projectId/tickets/:ticketId", async ({ req, res, params }) => {
      const input = await readOptionalBody(req, DeleteRequestSchema, "DeleteRequest");
      const expectedRevision = expectedRevisionFrom(req, input.expectedRevision);
      sendJson(
        res,
        200,
        await projects.deleteTicket(
          params.projectId,
          params.ticketId,
          expectedRevision === undefined ? {} : { expectedRevision },
        ),
      );
    }),
  ];

  const runRoutes: readonly Route[] = [
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/workers/:conversationId/entries",
      async ({ res, url, params }) => {
        const query = parseEntriesQuery(url);
        sendJson(
          res,
          200,
          await projects.listTicketEntries(
            params.projectId,
            params.ticketId,
            params.conversationId,
            query,
          ),
        );
      },
    ),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/workers/:conversationId/stream",
      async ({ req, res, url, params }) => {
        const window = parseWindowParams(url, req);
        await streams.handleTicketStream(
          req,
          res,
          params.projectId,
          params.ticketId,
          params.conversationId,
          window,
        );
      },
    ),
    route("GET", "/projects/:projectId/router/tasks", async ({ res, url, params }) => {
      const query = parseListTasksQuery(url);
      sendJson(res, 200, await projects.listTasks(params.projectId, { kind: "router" }, query));
    }),
    route("GET", "/projects/:projectId/router/tasks/:taskId", async ({ res, url, params }) => {
      const query = parseReadTaskQuery(url);
      sendJson(
        res,
        200,
        await projects.readTask(params.projectId, { kind: "router" }, params.taskId, query),
      );
    }),
    route(
      "GET",
      "/projects/:projectId/router/tasks/:taskId/stream",
      async ({ req, res, url, params }) => {
        const query = parseStreamTaskQuery(url);
        await streams.handleTaskStream(
          req,
          res,
          params.projectId,
          { kind: "router" },
          params.taskId,
          query,
        );
      },
    ),
    route("POST", "/projects/:projectId/router/tasks/:taskId/kill", async ({ res, params }) => {
      sendJson(
        res,
        200,
        await projects.killTask(params.projectId, { kind: "router" }, params.taskId),
      );
    }),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/workers/:conversationId/tasks",
      async ({ res, url, params }) => {
        const query = parseListTasksQuery(url);
        sendJson(
          res,
          200,
          await projects.listTasks(
            params.projectId,
            {
              kind: "ticket",
              ticketId: params.ticketId,
              conversationId: params.conversationId,
            },
            query,
          ),
        );
      },
    ),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/workers/:conversationId/tasks/:taskId",
      async ({ res, url, params }) => {
        const query = parseReadTaskQuery(url);
        sendJson(
          res,
          200,
          await projects.readTask(
            params.projectId,
            {
              kind: "ticket",
              ticketId: params.ticketId,
              conversationId: params.conversationId,
            },
            params.taskId,
            query,
          ),
        );
      },
    ),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/workers/:conversationId/tasks/:taskId/stream",
      async ({ req, res, url, params }) => {
        const query = parseStreamTaskQuery(url);
        await streams.handleTaskStream(
          req,
          res,
          params.projectId,
          {
            kind: "ticket",
            ticketId: params.ticketId,
            conversationId: params.conversationId,
          },
          params.taskId,
          query,
        );
      },
    ),
    route(
      "POST",
      "/projects/:projectId/tickets/:ticketId/workers/:conversationId/tasks/:taskId/kill",
      async ({ res, params }) => {
        sendJson(
          res,
          200,
          await projects.killTask(
            params.projectId,
            {
              kind: "ticket",
              ticketId: params.ticketId,
              conversationId: params.conversationId,
            },
            params.taskId,
          ),
        );
      },
    ),
  ];

  const inboxRoutes: readonly Route[] = [
    route("GET", "/projects/:projectId/inbox", async ({ res, params }) => {
      sendJson(res, 200, await projects.listInbox(params.projectId));
    }),
    route("POST", "/projects/:projectId/inbox/:inboxId/answer", async ({ req, res, params }) => {
      const input = await readBody(req, AnswerInboxRequestSchema, "AnswerInboxRequest");
      sendJson(res, 200, await projects.answerInbox(params.projectId, params.inboxId, input));
    }),
    route("POST", "/projects/:projectId/inbox/:inboxId/dismiss", async ({ res, params }) => {
      sendJson(res, 200, await projects.dismissInbox(params.projectId, params.inboxId));
    }),
  ];

  return [
    ...systemRoutes,
    ...providerRoutes,
    ...modelRoutes,
    ...skillsRoutes,
    ...mcpRoutes,
    ...settingsRoutes,
    ...projectRoutes,
    ...routerRoutes,
    ...todayRoutes,
    ...ticketRoutes,
    ...runRoutes,
    ...inboxRoutes,
  ];
}
