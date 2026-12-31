import type { IncomingMessage, ServerResponse } from "node:http";
import type { Schema, Static } from "@earendil-works/pi-schema";
import type { ProjectHandle } from "@eevee/core";
import {
  type AgentRef,
  AnswerQuestionRequestSchema,
  API_PREFIX,
  BuiltinModelMatchRequestSchema,
  CloseWorkerRequestSchema,
  CompactConversationRequestSchema,
  type CompactionFiles,
  CreateDirectoryRequestSchema,
  CreateProjectRequestSchema,
  CreateProviderRequestSchema,
  type DeleteTicketResponse,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  type FileThreadsResponse,
  ImportProviderModelsRequestSchema,
  type ListTasksResponse,
  LoginInputRequestSchema,
  MAX_PREVIEW_BYTES,
  MarkRequestSchema,
  type MarkResponse,
  type McpStateResponse,
  OpenWorkspaceFileRequestSchema,
  ProbeProviderRequestSchema,
  type ProjectHistoryPage,
  type ProjectId,
  type ProjectMcpStateResponse,
  type ProjectState,
  type ProjectTicketUsageResponse,
  type ProjectUsageResponse,
  PutGlobalMcpConfigRequestSchema,
  PutMcpConfigRequestSchema,
  PutSkillsPolicyRequestSchema,
  parseConfigBackup,
  type QuestionLocation,
  type ReadTaskResponse,
  ReconnectMcpRequestSchema,
  RefreshModelsRequestSchema,
  type RouterCalendar,
  RouterMessageLookupSchema,
  type RouterQuestionResponse,
  type RouterTurnsPage,
  type SearchTicketsResponse,
  SendMessageRequestSchema,
  SetApiKeyRequestSchema,
  SmokeTestModelRequestSchema,
  StartLoginRequestSchema,
  type TaskResponse,
  type Ticket,
  type TicketMentionsResponse,
  TicketMutationRequestSchema,
  type TicketResponse,
  type TreePage,
  UpdateProjectRequestSchema,
  UpsertGlobalMcpServerRequestSchema,
  UpsertMcpServerRequestSchema,
  UpsertProviderModelRequestSchema,
  UpsertProviderRequestSchema,
  WithdrawRouterInputRequestSchema,
  type WorkerMessagesPage,
  type WorkerResult,
  type WorkerTicketResponse,
} from "@eevee/protocol";
import { createDirectory, listDirectories } from "./directory-list.ts";
import type { Engine, ScopedMcpHandle } from "./engine.ts";
import { EngineError } from "./engine-error.ts";
import {
  MAX_MESSAGE_BODY_BYTES,
  type PathParamsFor,
  parseEntriesQuery,
  parseExportConfigQuery,
  parseFileThreadsQuery,
  parseListDirectoriesQuery,
  parseListTasksQuery,
  parseModelsQuery,
  parseProjectDirectoryQuery,
  parseProjectFilesQuery,
  parseProjectFileTreeQuery,
  parseProjectHistoryQuery,
  parseReadTaskQuery,
  parseResolveProjectFileQuery,
  parseRouterCalendarQuery,
  parseRouterTurnsQuery,
  parseSearchTicketsQuery,
  parseTicketMentionsQuery,
  parseTreeQuery,
  parseUploadQuery,
  parseWorkerMessagesQuery,
  prefixedRoutes,
  type Route,
  readBody,
  readJsonBody,
  readOptionalBody,
  readOptionalJsonBody,
  readUtf8Body,
  route,
  sendJson,
  validateQueryKeys,
  workspaceSelector,
} from "./http-io.ts";
import { openWorkspacePath } from "./native-open.ts";
import { ENGINE_VERSION } from "./runtime.ts";
import { checkForUpdate } from "./update-check.ts";
import { requireWorkspace } from "./workspace-files.ts";
import { getProjectGitStatus, getWorkspaceGitDiff } from "./workspace-git.ts";
import {
  serveCommittedImage,
  serveTaskLog,
  serveWorkspaceFile,
  workspaceServeCapability,
  writeWorkspaceFile,
} from "./workspace-preview.ts";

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
  getHandle: (projectId?: ProjectId) => ScopedMcpHandle<TState, TPutInput, TUpsertInput>,
): readonly Route[] {
  const mcpRoute = prefixedRoutes(prefix);
  const mcp = (params: PathParamsFor<ScopedMcpPrefix>) =>
    getHandle("projectId" in params ? params.projectId : undefined);

  return [
    mcpRoute("GET", "", ({ res, params }) => {
      sendJson(res, 200, mcp(params).getState());
    }),
    mcpRoute("PUT", "", async ({ req, res, params }) => {
      const input = await readBody(req, schemas.putConfig, schemas.putConfigLabel);
      sendJson(res, 200, await mcp(params).putConfig(input));
    }),
    mcpRoute("POST", "/reconnect", async ({ req, res, params }) => {
      const input = await readOptionalBody(req, ReconnectMcpRequestSchema, "ReconnectMcpRequest");
      sendJson(res, 200, await mcp(params).reconnect(input));
    }),
    mcpRoute("PUT", "/servers/:serverName", async ({ req, res, params }) => {
      const input = await readBody(req, schemas.upsertServer, schemas.upsertServerLabel);
      sendJson(res, 200, await mcp(params).upsertServer(params.serverName, input));
    }),
    mcpRoute("DELETE", "/servers/:serverName", async ({ res, params }) => {
      sendJson(res, 200, await mcp(params).deleteServer(params.serverName));
    }),
    mcpRoute("GET", "/servers/:serverName/logs", ({ res, params }) => {
      sendJson(res, 200, mcp(params).getLogs(params.serverName));
    }),
    mcpRoute("POST", "/servers/:serverName/auth/login", async ({ req, res, params }) => {
      const input = await readOptionalBody(req, StartLoginRequestSchema, "StartLoginRequest");
      if (input?.type === "api_key")
        throw new EngineError("invalid_request", "MCP sign-in requires OAuth");
      sendJson(res, 201, await mcp(params).startLogin(params.serverName));
    }),
    mcpRoute(
      "POST",
      "/servers/:serverName/auth/login/:sessionId/input",
      async ({ req, res, params }) => {
        const input = await readBody(req, LoginInputRequestSchema, "LoginInputRequest");
        sendJson(
          res,
          200,
          mcp(params).submitLoginInput(params.serverName, params.sessionId, input),
        );
      },
    ),
    mcpRoute("POST", "/servers/:serverName/auth/login/:sessionId/cancel", ({ res, params }) => {
      sendJson(res, 200, mcp(params).cancelLogin(params.serverName, params.sessionId));
    }),
    mcpRoute("DELETE", "/servers/:serverName/auth", async ({ res, params }) => {
      sendJson(res, 200, await mcp(params).logout(params.serverName));
    }),
  ];
}

const WORKER_PATH = "/projects/:projectId/tickets/:ticketId/workers/:workerId";
export const AGENT_PATHS = ["/projects/:projectId/router", WORKER_PATH] as const;

export function agentRef(params: PathParamsFor<(typeof AGENT_PATHS)[number]>): AgentRef {
  return "ticketId" in params
    ? { kind: "worker", ticketId: params.ticketId, workerId: params.workerId }
    : { kind: "router" };
}

function checkFileSelectors(query: URLSearchParams) {
  if (workspaceSelector(query) === null || query.getAll("relPath").length !== 1)
    throw new EngineError("invalid_request", "Expected exactly one workspace and relPath");
}

export function createEngineRoutes(engine: Engine): readonly Route[] {
  const { providers, settings, skills, projects } = engine;

  async function sendFrom<T>(
    res: ServerResponse,
    projectId: ProjectId,
    run: (project: ProjectHandle) => T | Promise<T>,
  ): Promise<void> {
    sendJson(res, 200, await engine.withProject(projectId, run));
  }

  async function sendTicket(
    res: ServerResponse,
    projectId: ProjectId,
    run: (project: ProjectHandle) => Promise<Ticket>,
  ): Promise<void> {
    const ticket = await engine.withProject(projectId, run);
    const body: TicketResponse = { ticket };
    sendJson(res, 200, body);
  }

  const systemRoutes: readonly Route[] = [
    route("GET", "/health", ({ res }) => {
      sendJson(res, 200, {
        ok: true,
        engineVersion: ENGINE_VERSION,
        pid: process.pid,
      });
    }),
    route("GET", "/system/update", async ({ res }) => {
      sendJson(res, 200, await checkForUpdate());
    }),
    route("GET", "/ready", async ({ res }) => {
      sendJson(res, 200, await engine.ready());
    }),
    route("GET", "/fs/directories", async ({ res, url }) => {
      const query = parseListDirectoriesQuery(url);
      const recentWorkspaces = projects
        .list()
        .projects.sort((a, b) => b.updatedAt - a.updatedAt)
        .flatMap((project) => project.workspaces.map(({ path }) => path));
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
      const input = await readBody(req, CreateProviderRequestSchema, "CreateProviderRequest");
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
  ];

  const skillsRoutes: readonly Route[] = [
    route("GET", "/skills", async ({ res }) => {
      sendJson(res, 200, await skills.list());
    }),
    route("PUT", "/skills/policy", async ({ req, res }) => {
      const input = await readBody(req, PutSkillsPolicyRequestSchema, "PutSkillsPolicyRequest");
      sendJson(res, 200, await skills.putPolicy(input));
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
    route("GET", "/projects", ({ res }) => {
      sendJson(res, 200, projects.list());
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
      await sendFrom<ProjectState>(res, params.projectId, (project) => project.snapshot());
    }),
    route("GET", "/projects/:projectId/history", async ({ res, url, params }) => {
      const query = parseProjectHistoryQuery(url);
      await sendFrom<ProjectHistoryPage>(res, params.projectId, (project) =>
        project.history(query),
      );
    }),
    route("GET", "/projects/:projectId/usage", async ({ res, params }) => {
      const { projectId } = params;
      await sendFrom<ProjectUsageResponse>(res, projectId, async (project) => ({
        projectId,
        ...(await project.usageReport()),
      }));
    }),
    route("GET", "/projects/:projectId/usage/tickets", async ({ res, params }) => {
      const { projectId } = params;
      await sendFrom<ProjectTicketUsageResponse>(res, projectId, async (project) => ({
        projectId,
        tickets: await project.ticketUsage(),
      }));
    }),
    route("GET", "/projects/:projectId/files/git-status", async ({ req, res, params }) => {
      await withDisconnectSignal(req, async (signal) => {
        sendJson(
          res,
          200,
          await getProjectGitStatus(projects.get(params.projectId).workspaces, signal),
        );
      });
    }),
    route("GET", "/projects/:projectId/files/git-diff", async ({ req, res, url, params }) => {
      checkFileSelectors(url.searchParams);
      await withDisconnectSignal(req, async (signal) => {
        sendJson(
          res,
          200,
          await getWorkspaceGitDiff(
            projects.get(params.projectId).workspaces,
            url.searchParams.get("workspace"),
            url.searchParams.get("relPath"),
            signal,
          ),
        );
      });
    }),
    route("POST", "/projects/:projectId/assets", async ({ req, res, url, params }) => {
      const asset = await projects.assets.upload(params.projectId, parseUploadQuery(url), req);
      sendJson(res, 201, asset);
    }),
    route("GET", "/projects/:projectId/assets", async ({ res, url, params }) => {
      const upload = parseUploadQuery(url);
      const asset = await projects.assets.lookup(params.projectId, upload);
      if (!asset)
        throw new EngineError("file_not_found", "The upload has not completed.", {
          params: { path: upload.name },
        });
      sendJson(res, 200, asset);
    }),
    route("GET", "/projects/:projectId/asset-usage", async ({ res, params }) => {
      sendJson(res, 200, await projects.assets.usage(params.projectId));
    }),
    route("DELETE", "/projects/:projectId/assets/:assetId", async ({ res, params }) => {
      sendJson(res, 200, await projects.assets.discard(params.projectId, params.assetId));
    }),
    route("GET", "/projects/:projectId/assets/:assetId", ({ res, params }) =>
      projects.assets.serve(params.projectId, params.assetId, res),
    ),
    route("GET", "/projects/:projectId/blobs/:blobId", async ({ res, params }) => {
      const blob = await projects.conversationBlobs(params.projectId).read(params.blobId);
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
    route("GET", "/projects/:projectId/files/raw", async ({ req, res, url, params }) => {
      checkFileSelectors(url.searchParams);
      const workspace = url.searchParams.get("workspace");
      const relPath = url.searchParams.get("relPath");
      if (url.searchParams.get("revision") === "HEAD")
        await serveCommittedImage(
          res,
          projects.get(params.projectId).workspaces,
          workspace,
          relPath,
        );
      else
        await serveWorkspaceFile(res, projects.fileRoots(params.projectId), workspace, relPath, {
          range: req.headers.range,
          snapshot: req.headers["x-file-snapshot"] === "1",
        });
    }),
    route("PUT", "/projects/:projectId/files/raw", async ({ req, res, url, params }) => {
      checkFileSelectors(url.searchParams);
      const workspaces = () => projects.fileRoots(params.projectId);
      const body = await readUtf8Body(req, MAX_PREVIEW_BYTES);
      sendJson(
        res,
        200,
        await writeWorkspaceFile(
          workspaces,
          url.searchParams,
          body,
          req.headers["if-match"],
          (path) => engine.workspaceIndex.invalidatePath(path),
        ),
      );
    }),
    route("POST", "/projects/:projectId/files/open", async ({ req, res, params }) => {
      const input = await readBody(req, OpenWorkspaceFileRequestSchema, "OpenWorkspaceFileRequest");
      await openWorkspacePath(projects.fileRoots(params.projectId), input);
      sendJson(res, 200, { ok: true });
    }),
    route(
      "GET",
      "/projects/:projectId/files/serve/:workspace/*filePath",
      async ({ req, res, params }) => {
        const { projectId, workspace, filePath } = params;
        const workspaces = projects.fileRoots(projectId);
        const capability = workspaceServeCapability(
          projectId,
          requireWorkspace(workspaces, workspace),
        );
        const authorized = filePath.startsWith(`${capability}/`);
        const fetchSite = req.headers["sec-fetch-site"];
        const crossSite =
          req.headers.origin === "null" || fetchSite === "cross-site" || fetchSite === "same-site";
        const scope = `http://${req.headers.host}${API_PREFIX}/projects/${encodeURIComponent(projectId)}/files/serve/${workspace}/${capability}/`;
        await serveWorkspaceFile(
          res,
          workspaces,
          workspace,
          authorized ? filePath.slice(capability.length + 1) : filePath,
          { range: req.headers.range, asset: { scope, authorized, crossSite } },
        );
      },
    ),
    route("GET", "/projects/:projectId/files/resolve", async ({ res, url, params }) => {
      const ref = parseResolveProjectFileQuery(url);
      sendJson(res, 200, await projects.resolveFile(params.projectId, ref));
    }),
    route("GET", "/projects/:projectId/files/directory", async ({ req, res, url, params }) => {
      const query = parseProjectDirectoryQuery(url);
      await withDisconnectSignal(req, async (signal) => {
        sendJson(res, 200, await projects.listDirectory(params.projectId, query, signal));
      });
    }),
    route("GET", "/projects/:projectId/files/tree", async ({ res, url, params }) => {
      const query = parseProjectFileTreeQuery(url);
      sendJson(res, 200, await projects.listFileTree(params.projectId, query));
    }),
    route("GET", "/projects/:projectId/files", async ({ res, url, params }) => {
      const query = parseProjectFilesQuery(url);
      sendJson(res, 200, await projects.listFiles(params.projectId, query));
    }),
    route("GET", "/projects/:projectId/skills", async ({ res, params }) => {
      sendJson(res, 200, await skills.list(params.projectId));
    }),
    route("PUT", "/projects/:projectId/skills/policy", async ({ req, res, params }) => {
      const input = await readBody(req, PutSkillsPolicyRequestSchema, "PutSkillsPolicyRequest");
      sendJson(res, 200, await skills.putPolicy(input, params.projectId));
    }),
    ...createScopedMcpRoutes(
      "/projects/:projectId/mcp",
      {
        putConfig: PutMcpConfigRequestSchema,
        putConfigLabel: "PutMcpConfigRequest",
        upsertServer: UpsertMcpServerRequestSchema,
        upsertServerLabel: "UpsertMcpServerRequest",
      },
      (projectId) => {
        if (projectId === undefined) throw new EngineError("invalid_request", "Missing projectId");
        return engine.mcp(projectId);
      },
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
    route("POST", "/projects/:projectId/router/stop", async ({ res, params }) => {
      sendJson(res, 200, await projects.restoreRouterInputs(params.projectId));
    }),
    route("POST", "/projects/:projectId/router/queue/withdraw", async ({ req, res, params }) => {
      const { id } = await readBody(
        req,
        WithdrawRouterInputRequestSchema,
        "WithdrawRouterInputRequest",
      );
      sendJson(res, 200, await projects.restoreRouterInputs(params.projectId, id));
    }),
    route("GET", "/projects/:projectId/router/returns", async ({ res, params }) => {
      sendJson(res, 200, await projects.listRouterReturns(params.projectId));
    }),
    route("POST", "/projects/:projectId/router/returns/dismiss", async ({ req, res, params }) => {
      const { id } = await readBody(
        req,
        WithdrawRouterInputRequestSchema,
        "DismissRouterReturnRequest",
      );
      sendJson(res, 200, await projects.dismissRouterReturn(params.projectId, id));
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
    route("GET", "/projects/:projectId/router/calendar", async ({ res, url, params }) => {
      const query = parseRouterCalendarQuery(url);
      await sendFrom<RouterCalendar>(res, params.projectId, ({ router }) => router.calendar(query));
    }),
    route("GET", "/projects/:projectId/router/tree", async ({ res, url, params }) => {
      const query = parseTreeQuery(url);
      await sendFrom<TreePage>(res, params.projectId, ({ router }) => router.tree(query));
    }),
    route("GET", "/projects/:projectId/router/turns", async ({ res, url, params }) => {
      const query = parseRouterTurnsQuery(url);
      await sendFrom<RouterTurnsPage>(res, params.projectId, ({ router }) => router.turns(query));
    }),
    route("GET", "/projects/:projectId/router/threads", async ({ res, url, params }) => {
      const query = parseFileThreadsQuery(url);
      await sendFrom<FileThreadsResponse>(res, params.projectId, ({ router }) =>
        router.fileThreads(query),
      );
    }),
    route(
      "POST",
      "/projects/:projectId/router/messages/lookup",
      async ({ req, res, url, params }) => {
        validateQueryKeys(url, {});
        const input = await readBody(req, RouterMessageLookupSchema, "RouterMessageLookup");
        await sendFrom(res, params.projectId, ({ router }) => router.lookupMessages(input));
      },
    ),
    route("PATCH", "/projects/:projectId/router/mark", async ({ req, res, url, params }) => {
      validateQueryKeys(url, {});
      const input = await readBody(req, MarkRequestSchema, "MarkRequest");
      await sendFrom<MarkResponse>(res, params.projectId, async ({ router }) => ({
        ok: true,
        marks: await router.mark(input),
      }));
    }),
  ];

  const ticketRoutes: readonly Route[] = [
    route("GET", "/projects/:projectId/tasks", async ({ res, params, url }) => {
      const query = parseListTasksQuery(url);
      await sendFrom(res, params.projectId, async ({ backgroundTasks }) => ({
        tasks: await backgroundTasks.listProject(query),
      }));
    }),
    route("GET", "/projects/:projectId/tasks/:taskId", async ({ res, params }) => {
      await sendFrom(res, params.projectId, async ({ backgroundTasks }) => ({
        task: await backgroundTasks.lookup(params.taskId),
      }));
    }),
    route("GET", "/projects/:projectId/tickets", async ({ res, url, params }) => {
      const query = parseSearchTicketsQuery(url);
      await sendFrom<SearchTicketsResponse>(res, params.projectId, ({ tickets }) =>
        tickets.search(query),
      );
    }),
    route(
      "GET",
      "/projects/:projectId/tickets/:ticketId/mentions",
      async ({ res, url, params }) => {
        const query = parseTicketMentionsQuery(url);
        await sendFrom<TicketMentionsResponse>(res, params.projectId, ({ tickets }) =>
          tickets.mentions(params.ticketId, query),
        );
      },
    ),
    route("GET", "/projects/:projectId/workers/:workerId", async ({ res, params }) => {
      await sendFrom<WorkerTicketResponse>(res, params.projectId, async ({ tickets }) => ({
        ticketId: await tickets.workerTicket(params.workerId),
      }));
    }),
    route("GET", `${WORKER_PATH}/messages`, async ({ req, res, params, url }) => {
      const query = parseWorkerMessagesQuery(url);
      const { ticketId, workerId } = params;
      await withDisconnectSignal(req, (signal) =>
        sendFrom<WorkerMessagesPage>(res, params.projectId, ({ agents }) =>
          agents.messages({ kind: "worker", ticketId, workerId }, query, signal),
        ),
      );
    }),
    route("GET", `${WORKER_PATH}/result`, async ({ res, params }) => {
      await sendFrom<WorkerResult>(res, params.projectId, ({ tickets }) =>
        tickets.result(params.ticketId, params.workerId),
      );
    }),
    route("GET", "/projects/:projectId/tickets/:ticketId", async ({ res, params }) => {
      await sendTicket(res, params.projectId, ({ tickets }) => tickets.get(params.ticketId));
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/open", async ({ req, res, params }) => {
      const input = await readBody(req, TicketMutationRequestSchema, "TicketMutationRequest");
      await sendTicket(res, params.projectId, ({ tickets }) =>
        tickets.open(params.ticketId, input),
      );
    }),
    route("POST", "/projects/:projectId/tickets/:ticketId/close", async ({ req, res, params }) => {
      const input = await readBody(req, TicketMutationRequestSchema, "TicketMutationRequest");
      await sendTicket(res, params.projectId, ({ tickets }) =>
        tickets.close(params.ticketId, input),
      );
    }),
    route("POST", `${WORKER_PATH}/close`, async ({ req, res, params }) => {
      const input = await readOptionalBody(req, CloseWorkerRequestSchema, "CloseWorkerRequest");
      await sendFrom(res, params.projectId, ({ tickets }) =>
        tickets.closeWorker(params.ticketId, params.workerId, { stopTasks: input.stopTasks }),
      );
    }),
    route("DELETE", "/projects/:projectId/tickets/:ticketId", async ({ req, res, params }) => {
      const input = await readBody(req, TicketMutationRequestSchema, "TicketMutationRequest");
      const id = await engine.withProject(params.projectId, ({ tickets }) =>
        tickets.delete(params.ticketId, input),
      );
      sendJson(res, 200, { ok: true, id } satisfies DeleteTicketResponse);
    }),
  ];

  const agentRoutes = AGENT_PATHS.flatMap((prefix) => {
    const agentRoute = prefixedRoutes(prefix);
    return [
      agentRoute("GET", "/entries", async ({ res, url, params }) => {
        const query = parseEntriesQuery(url);
        sendJson(res, 200, await projects.listEntries(params.projectId, agentRef(params), query));
      }),
      agentRoute("GET", "/entries/:entryId/files", async ({ res, params }) => {
        await sendFrom<CompactionFiles>(res, params.projectId, ({ agents }) =>
          agents.compactionFiles(agentRef(params), params.entryId),
        );
      }),
      agentRoute("GET", "/tasks", async ({ res, url, params }) => {
        const query = parseListTasksQuery(url);
        await sendFrom<ListTasksResponse>(res, params.projectId, async ({ backgroundTasks }) => ({
          tasks: [...(await backgroundTasks.list(agentRef(params), query))],
        }));
      }),
      agentRoute("GET", "/tasks/:taskId", async ({ res, url, params }) => {
        const query = parseReadTaskQuery(url);
        await sendFrom<ReadTaskResponse>(res, params.projectId, ({ backgroundTasks }) =>
          backgroundTasks.read(agentRef(params), params.taskId, query),
        );
      }),
      agentRoute("GET", "/tasks/:taskId/log", async ({ req, res, params }) => {
        const { task } = await engine.withProject(params.projectId, ({ backgroundTasks }) =>
          backgroundTasks.read(agentRef(params), params.taskId),
        );
        await serveTaskLog(res, task, req.headers.range);
      }),
      agentRoute("POST", "/tasks/:taskId/kill", async ({ res, params }) => {
        await sendFrom<TaskResponse>(res, params.projectId, async ({ backgroundTasks }) => ({
          task: await backgroundTasks.kill(agentRef(params), params.taskId),
        }));
      }),
      agentRoute("POST", "/tasks/:taskId/handoff", async ({ res, params }) => {
        await sendFrom<TaskResponse>(res, params.projectId, async ({ backgroundTasks }) => ({
          task: await backgroundTasks.handoff(agentRef(params), params.taskId),
        }));
      }),
    ];
  });

  const questionRoutes: readonly Route[] = [
    route("GET", "/projects/:projectId/questions/:questionId", async ({ res, params }) => {
      await sendFrom<RouterQuestionResponse>(res, params.projectId, async ({ questions }) => ({
        item: await questions.get(params.questionId),
      }));
    }),
    route("GET", "/projects/:projectId/questions/:questionId/location", async ({ res, params }) => {
      await sendFrom<QuestionLocation>(res, params.projectId, ({ questions }) =>
        questions.locate(params.questionId),
      );
    }),
    route(
      "POST",
      "/projects/:projectId/questions/:questionId/answer",
      async ({ req, res, params }) => {
        const input = await readBody(req, AnswerQuestionRequestSchema, "AnswerQuestionRequest");
        await sendFrom<RouterQuestionResponse>(res, params.projectId, async ({ questions }) => ({
          item: await questions.answer(params.questionId, input),
        }));
      },
    ),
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
    ...ticketRoutes,
    ...agentRoutes,
    ...questionRoutes,
  ];
}
