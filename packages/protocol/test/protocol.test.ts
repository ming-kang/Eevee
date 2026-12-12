import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import {
  type ConversationStreamEvent,
  createEeveeClient,
  EeveeApiError,
  EeveeClient,
  type LoginStreamEvent,
  type ProjectEventsStreamEvent,
  type ProjectSummariesStreamEvent,
  type ScopedMcpClient,
  type ScopedSkillsClient,
} from "../src/client.ts";
import {
  AffectedModelReferenceSchema,
  AffectedModelRoleSchema,
  AgentDocPayloadSchema,
  ApiErrorSchema,
  AskUserToolDetailsSchema,
  AuthTypeSchema,
  BackgroundTaskRecordSchema,
  BuiltinModelMatchRequestSchema,
  BuiltinModelMatchResponseSchema,
  buildTaskLineMatcher,
  CompatFieldInfoSchema,
  ConfigBundleSchema,
  ContentBlockSchema,
  CreateProjectRequestSchema,
  DEFAULT_DISABLED_TOOLS,
  DEFAULT_MCP_EXPOSURE,
  DeleteProjectResponseSchema,
  DeleteProviderResponseSchema,
  DeltaOpSchema,
  deepEqualJson,
  describeProviderConnectionNote,
  describeProviderConnectionUrl,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  EntriesQuerySchema,
  effectiveContextTokens,
  estimateTokens,
  extractContentText,
  extractContentThinking,
  extractContentToolCalls,
  GrepMatchDetailSchema,
  GrepToolDetailsSchema,
  HealthResponseSchema,
  ImportProviderModelsRequestSchema,
  ImportProviderModelsResponseSchema,
  InboxAnsweredNoticeDataSchema,
  InboxDismissedNoticeDataSchema,
  InboxIdSchema,
  InboxKindSchema,
  InboxStatusSchema,
  isActiveTaskStatus,
  isMcpHttpConfig,
  isMcpOverrideEntry,
  isMcpStdioConfig,
  isSecretReference,
  isSensitiveHeaderName,
  isTerminalTaskStatus,
  ListDirectoriesQuerySchema,
  ListDirectoriesResponseSchema,
  ListModelsResponseSchema,
  ListProvidersResponseSchema,
  ListTasksQuerySchema,
  LiveDocPayloadSchema,
  LoginAuthEventSchema,
  LoginCompleteEventSchema,
  LoginErrorEventSchema,
  LoginInputRequestSchema,
  LoginPromptEventSchema,
  MCP_EXPOSURES,
  MCP_SERVER_NAME_RE,
  McpExposureSchema,
  McpHttpServerConfigSchema,
  McpLogsResponseSchema,
  McpServerConfigSchema,
  McpServerEntryInputSchema,
  McpServerOverrideSchema,
  McpServerRolesInputSchema,
  McpServerRolesPatchSchema,
  McpServerRolesSchema,
  McpServerSnapshotSchema,
  McpServerStatusSchema,
  McpServerToolSummarySchema,
  type McpStateResponse,
  McpStateResponseSchema,
  McpStdioServerConfigSchema,
  MemoryDreamerStatusSchema,
  MemoryRowDetailSchema,
  MemoryRowKindSchema,
  MemorySearchResponseSchema,
  MemorySearchToolDetailsSchema,
  MemoryZoomToolDetailsSchema,
  ModelDetailSchema,
  ModelEntryConfigSchema,
  ModelInfoSchema,
  ModelOverrideConfigSchema,
  ModelProfileSchema,
  ModelProfilesDocumentSchema,
  ModelsConfigDiagnosticSchema,
  ModelsConfigInputSchema,
  ModelsQuerySchema,
  mcpConnectionFieldsMatch,
  mergeRedactedHeaders,
  mergeRedactedRecord,
  modelCatalogUrl,
  NoticeDataSchema,
  normalizeMcpExposure,
  OkResponseSchema,
  PartialModelCostSchema,
  PatchMcpServerRequestSchema,
  PatchSkillsPolicyRequestSchema,
  PROTOCOL_VERSION,
  PROVIDER_BASE_URL_ERRORS,
  ProbeProviderRequestSchema,
  ProbeProviderResponseSchema,
  ProjectDiagnosticSchema,
  ProjectDreamerDiagnosticSchema,
  ProjectDreamerStateSchema,
  ProjectIdSchema,
  type ProjectMcpStateResponse,
  ProjectMcpStateResponseSchema,
  ProjectMemoryResponseSchema,
  ProjectSummarySchema,
  ProjectTaskItemSchema,
  ProjectUsageResponseSchema,
  ProviderCatalogResponseSchema,
  ProviderConfigSchema,
  ProviderDetailResponseSchema,
  ProviderSummarySchema,
  PutGlobalMcpConfigRequestSchema,
  PutMcpConfigRequestSchema,
  PutProjectMemoryRequestSchema,
  PutSkillsPolicyRequestSchema,
  parseAgentDocPayload,
  parseAskUserToolDetails,
  parseConversationView,
  parseGrepToolDetails,
  parseLiveDocPayload,
  parseMemorySearchToolDetails,
  parseMemoryZoomToolDetails,
  parseNoticeData,
  parseOptionalWithSchema,
  parseShellToolDetails,
  parseSseStream,
  parseSubmissionQueuePayload,
  parseTaskNotificationData,
  parseToolResultDiagnostics,
  providerBaseUrlPlaceholder,
  REDACTED_SECRET,
  ReadinessAreaSchema,
  ReadinessIssueSchema,
  ReadinessReportSchema,
  ReadTaskQuerySchema,
  ReconnectMcpRequestSchema,
  ReconnectMcpResponseSchema,
  RefreshModelsRequestSchema,
  RefreshModelsResponseSchema,
  ReloadModelsResponseSchema,
  RouterActivitySchema,
  RunFailureSummarySchema,
  redactEnvMap,
  redactHeaders,
  redactSecretValue,
  resolveRedactedSecret,
  SchemaValidationError,
  SetApiKeyRequestSchema,
  ShellToolDetailsSchema,
  SkillDiagnosticSchema,
  SkillEntrySchema,
  SkillPolicyMapSchema,
  SkillsListResponseSchema,
  SkillTriggerModeSchema,
  SmokeTestModelRequestSchema,
  SmokeTestModelResponseSchema,
  StartLoginRequestSchema,
  StartLoginResponseSchema,
  StreamTaskQuerySchema,
  SubmissionQueuePayloadSchema,
  summarizeUsageState,
  TASK_FILTER_MAX_CONTEXT_LINES,
  TaskNotificationDataSchema,
  THINKING_LEVELS,
  ThinkingLevelConfigSchema,
  TicketIdSchema,
  TicketReportNoticeDataSchema,
  TicketStatusSchema,
  TOGGLEABLE_TOOLS,
  TodayNodeIdSchema,
  ToolResultEntryDataSchema,
  ToolsSettingsSchema,
  UpdateProjectRequestSchema,
  UpsertGlobalMcpServerRequestSchema,
  UpsertMcpServerRequestSchema,
  UpsertProviderModelRequestSchema,
  UpsertProviderRequestSchema,
  UsageMetricsSchema,
  UsageStateSchema,
  validateProviderBaseUrl,
  validateProviderBaseUrlCode,
  validateTaskReadOptions,
  WindowQuerySchema,
} from "../src/index.ts";

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

function makeSampleInboxItem(
  overrides: {
    id?: string;
    ticketId?: string;
    status?: "pending" | "answered" | "dismissed" | "expired";
  } = {},
) {
  return {
    id: overrides.id ?? "inb-1",
    ...(overrides.ticketId === undefined ? {} : { ticketId: overrides.ticketId }),
    kind: "question" as const,
    status: overrides.status ?? "pending",
    payload: {
      kind: "question" as const,
      items: [{ question: "Which target?", options: ["a", "b"], recommended: "a" }],
    },
    createdAt: 12,
    updatedAt: 12,
  };
}

test("protocol schemas validate canonical IDs, enums, readiness, ApiError, and health payloads", () => {
  assert.equal(compile(ProjectIdSchema).check("demo-1.a_b"), true);
  assert.equal(compile(ProjectIdSchema).check("-bad"), false);
  assert.equal(compile(ProjectIdSchema).check("a".repeat(65)), false);

  assert.equal(compile(TicketIdSchema).check("tk-0a1b2c3d"), true);
  assert.equal(compile(TicketIdSchema).check("worker-3"), false);
  assert.equal(compile(TodayNodeIdSchema).check("n-0a1b2c3d"), true);
  assert.equal(compile(TodayNodeIdSchema).check("note-0123456789ab"), false);

  assert.equal(compile(InboxIdSchema).check("inb-1"), true);
  assert.equal(compile(InboxIdSchema).check("inb-42"), true);
  assert.equal(compile(InboxIdSchema).check("inb-0"), false);
  assert.equal(compile(InboxIdSchema).check("q1"), false);

  for (const status of [
    "draft",
    "running",
    "stopping",
    "review",
    "blocked",
    "stopped",
    "failed",
    "done",
  ]) {
    assert.equal(compile(TicketStatusSchema).check(status), true);
  }
  assert.equal(compile(TicketStatusSchema).check("finished"), false);

  for (const kind of ["question", "review", "failure"]) {
    assert.equal(compile(InboxKindSchema).check(kind), true);
  }
  assert.equal(compile(InboxKindSchema).check("notice"), false);

  for (const status of ["pending", "answered", "dismissed"]) {
    assert.equal(compile(InboxStatusSchema).check(status), true);
  }
  assert.equal(compile(InboxStatusSchema).check("withdrawn"), false);
  assert.equal(compile(InboxStatusSchema).check("expired"), false);

  for (const activity of ["idle", "running", "failed"]) {
    assert.equal(compile(RouterActivitySchema).check(activity), true);
  }
  assert.equal(compile(RouterActivitySchema).check("queued"), false);

  for (const area of ["workspace", "router_model", "worker_model", "auth", "engine"]) {
    assert.equal(compile(ReadinessAreaSchema).check(area), true);
  }
  assert.equal(compile(ReadinessAreaSchema).check("network"), false);

  assert.equal(
    compile(ApiErrorSchema).check({
      code: "not_ready",
      message: "Router model not configured",
      retryable: false,
      detail: "Configure a default model",
    }),
    true,
  );
  assert.equal(compile(ApiErrorSchema).check({ code: "bad", message: "Nope" }), true);
  assert.equal(compile(ApiErrorSchema).check({ code: "", message: "Nope" }), false);
  assert.equal(
    compile(ApiErrorSchema).check({ code: "bad", message: "Nope", retryable: "yes" }),
    false,
  );

  const issue = {
    code: "missing_router_model",
    message: "Configure router model",
    area: "router_model",
  };
  assert.equal(compile(ReadinessIssueSchema).check(issue), true);
  assert.equal(compile(ReadinessReportSchema).check({ ready: false, issues: [issue] }), true);
  assert.equal(compile(ReadinessReportSchema).check({ ready: true, issues: [] }), true);
  assert.equal(compile(ReadinessReportSchema).check({ ready: "yes", issues: [] }), false);

  assert.equal(
    compile(RunFailureSummarySchema).check({ reason: "model_error", detail: "HTTP 500" }),
    true,
  );
  assert.equal(compile(RunFailureSummarySchema).check({ reason: "" }), false);

  const checkHealth = compile(HealthResponseSchema);
  assert.equal(
    checkHealth.check({ ok: true, protocolVersion: PROTOCOL_VERSION, engineVersion: "0.0.1" }),
    true,
  );
  assert.equal(
    checkHealth.check({
      ok: true,
      protocolVersion: PROTOCOL_VERSION,
      engineVersion: "0.0.1",
      pid: 1234,
    }),
    true,
  );
  assert.equal(
    checkHealth.check({
      ok: false,
      protocolVersion: PROTOCOL_VERSION,
      engineVersion: "0.0.1",
    }),
    false,
  );
});

test("parseConversationView and content helpers extract live, queued inputs, agent, and usage", () => {
  assert.equal(extractContentText("plain"), "plain");
  assert.equal(
    extractContentText([
      { type: "thinking", thinking: "plan" },
      { type: "text", text: "line 1" },
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: "line 2" },
    ]),
    "line 1\nline 2",
  );
  assert.equal(extractContentText(null), "");
  assert.equal(
    extractContentThinking([
      { type: "thinking", thinking: "step 1" },
      { type: "text", text: "hello" },
      { type: "thinking", thinking: "step 2" },
    ]),
    "step 1\n\nstep 2",
  );
  assert.equal(extractContentThinking("not-array"), "");
  assert.deepEqual(
    extractContentToolCalls([
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
      { type: "toolCall", id: "c2", name: "ls" },
      { type: "text", text: "ignore" },
    ]),
    [
      { id: "c1", name: "read", arguments: { path: "a.ts" } },
      { id: "c2", name: "ls", arguments: {} },
    ],
  );
  assert.deepEqual(extractContentToolCalls(undefined), []);

  assert.deepEqual(parseConversationView(undefined), {
    live: {
      busy: false,
      turns: 0,
      partialText: "",
      partialThinking: "",
      partialToolCalls: [],
      activeTools: [],
      nestedTools: [],
      compacting: false,
    },
    queuedInputs: [],
    agent: {},
  });

  assert.equal(summarizeUsageState(undefined), undefined);
  assert.equal(summarizeUsageState({ models: {}, tools: {} }), undefined);

  const parsed = parseConversationView({
    conversation: { id: 1 },
    entries: [],
    docs: {
      "pi.live": {
        run: { taskId: 7, turns: 3 },
        generation: {
          attempt: 2,
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Checking files" },
              { type: "text", text: "Working on it" },
              { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "npm test" } },
            ],
          },
          retry: { at: 500, error: "rate limit" },
          deferred: { pollAt: 600 },
        },
        tools: [
          {
            callId: "tc1",
            name: "bash",
            status: "running",
            output: "running...",
            diagnostics: [{ severity: "info", message: "ok" }],
          },
        ],
        nestedTools: [
          {
            callId: "tc1/c1",
            parentCallId: "tc1",
            parentTaskId: 10,
            taskId: 11,
            name: "read",
            status: "done",
            arguments: { path: "src/app.ts" },
            summary: { isError: false, durationMs: 42 },
          },
        ],
        compactions: [{ id: 1 }],
        runFailure: { reason: "model_error", detail: "503" },
      },
      "pi.inbox": {
        items: [
          { id: 1, mode: "steer", content: "focus on tests" },
          {
            id: 2,
            mode: "followUp",
            content: [{ type: "text", text: "handoff notice" }],
            entry: { kind: "eevee.notice" },
          },
          { id: 3, mode: "write", entry: { kind: "pi.reset" } },
        ],
      },
      "pi.agent": {
        model: { provider: "anthropic", modelId: "claude-opus-4-6" },
        thinkingLevel: "high",
        cwd: "/repo",
      },
      "pi.usage": {
        models: {
          "anthropic/claude-opus-4-6": {
            input: 100,
            output: 50,
            cacheRead: 20,
            cacheWrite: 10,
            totalTokens: 180,
            cost: { input: 0.1, output: 0.12, cacheRead: 0.01, cacheWrite: 0.02, total: 0.25 },
          },
        },
        tools: {
          search: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0.05, output: 0.075, cacheRead: 0, cacheWrite: 0, total: 0.125 },
          },
        },
      },
    },
  });

  assert.deepEqual(parsed.live, {
    busy: true,
    turns: 3,
    attempt: 2,
    partialText: "Working on it",
    partialThinking: "Checking files",
    partialToolCalls: [{ id: "tc1", name: "bash", arguments: { command: "npm test" } }],
    activeTools: [
      {
        callId: "tc1",
        name: "bash",
        status: "running",
        output: "running...",
        diagnostics: [{ severity: "info", message: "ok" }],
      },
    ],
    nestedTools: [
      {
        callId: "tc1/c1",
        parentCallId: "tc1",
        parentTaskId: 10,
        taskId: 11,
        name: "read",
        status: "done",
        arguments: { path: "src/app.ts" },
        summary: { isError: false, durationMs: 42 },
      },
    ],
    compacting: true,
    retryError: "rate limit",
    retryAt: 500,
    deferredPollAt: 600,
    runFailure: { reason: "model_error", detail: "503" },
  });
  assert.deepEqual(parsed.queuedInputs, [
    { id: 1, mode: "steer", text: "focus on tests" },
    { id: 2, mode: "followUp", text: "handoff notice", entryKind: "eevee.notice" },
  ]);
  assert.deepEqual(parsed.agent, {
    model: { provider: "anthropic", modelId: "claude-opus-4-6", thinkingLevel: "high" },
    modelLabel: "anthropic/claude-opus-4-6",
    thinkingLevel: "high",
    cwd: "/repo",
  });
  assert.deepEqual(parsed.usage, {
    input: 110,
    output: 55,
    cacheRead: 20,
    cacheWrite: 10,
    totalTokens: 195,
    cost: 0.375,
  });

  const malformed = parseConversationView({
    conversation: { id: 2 },
    entries: [],
    docs: {
      "pi.live": { tools: [{ callId: "x", name: "bash", status: "bogus" }] },
      "pi.inbox": { items: [{ id: "bad", mode: "steer", content: "x" }] },
      "pi.agent": { maxTurns: 0 },
      "pi.usage": { models: {}, tools: {} },
    },
  });
  assert.equal(malformed.live.busy, false);
  assert.deepEqual(malformed.queuedInputs, []);
  assert.deepEqual(malformed.agent, {});
  assert.equal(malformed.usage, undefined);
});

test("tool settings and diagnostics schemas validate policies and reject removed fields", () => {
  const tools = {
    router: { read: true, ls: false },
    worker: { bash: false, powershell: true, grep: true },
  };
  assert.equal(compile(ToolsSettingsSchema).check(tools), true);
  assert.equal(compile(ToolsSettingsSchema).check({}), true);
  assert.equal(compile(ToolsSettingsSchema).check({ worker: { bash: "yes" } }), false);

  assert.equal(compile(EngineSettingsSchema).check({ tools }), true);
  assert.equal(
    compile(EngineSettingsSchema).check({ promptTemplates: [{ name: "a", content: "b" }] }),
    false,
  );
  assert.equal(compile(EngineSettingsPatchSchema).check({ promptTemplates: null }), false);

  assert.equal(
    compile(ProjectDiagnosticSchema).check({
      id: "demo",
      title: "Demo",
      state: "active",
      runningTickets: 2,
      totalTickets: 5,
      pendingInbox: 1,
      dreamerRunning: true,
    }),
    true,
  );
  assert.equal(
    compile(ProjectDiagnosticSchema).check({
      id: "demo",
      title: "Demo",
      state: "active",
      activeWorkers: 1,
      dreamerRunning: false,
    }),
    false,
  );

  const project = {
    id: "tools-demo",
    title: "Tools Demo",
    workspaces: ["/tmp/tools-demo"],
    tools,
    createdAt: 1,
    updatedAt: 2,
  };
  assert.equal(compile(ProjectSummarySchema).check(project), true);
  assert.equal(
    compile(CreateProjectRequestSchema).check({ workspaces: ["/tmp/tools-demo"], tools }),
    true,
  );
  assert.equal(compile(UpdateProjectRequestSchema).check({ tools }), true);
  assert.equal(compile(UpdateProjectRequestSchema).check({ tools: null }), true);
  assert.equal(
    compile(CreateProjectRequestSchema).check({ workspaces: ["/tmp"], tools: null }),
    false,
  );

  assert.deepEqual(TOGGLEABLE_TOOLS, [
    "read",
    "write",
    "edit",
    "bash",
    "powershell",
    "codemode",
    "tasks",
    "ls",
    "find",
    "grep",
  ]);
  assert.deepEqual(DEFAULT_DISABLED_TOOLS, ["powershell", "ls", "find", "grep"]);
});

test("parseSseStream handles chunk splits, CRLF/LF/CR, multi-line data, id, comments, and cancellation", async () => {
  const encoder = new TextEncoder();
  const chunks = [
    "\uFEFF: keepalive comment\r",
    "\nid: 1\r",
    'event: snapshot\rdata: {"a":1}\r\n',
    "data: line2\n\n",
    "data:first\n",
    "data:  second\r\r",
    "id: bad\u0000id\nevent: ignored\n\n",
    "event: trailing\ndata: incomplete",
  ];

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });

  const events = [];
  for await (const event of parseSseStream(stream)) {
    events.push(event);
  }

  assert.deepEqual(events, [
    { event: "snapshot", data: '{"a":1}\nline2', id: "1" },
    { event: "message", data: "first\n second", id: "1" },
  ]);

  let cancelled = false;
  const ac = new AbortController();
  const blockingStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("event: one\ndata: ok\n\n"));
    },
    cancel() {
      cancelled = true;
    },
  });

  const seen: string[] = [];
  for await (const event of parseSseStream(blockingStream, ac.signal)) {
    seen.push(event.data);
    ac.abort();
  }
  assert.deepEqual(seen, ["ok"]);
  assert.equal(cancelled, true);

  let closedOnBreak = false;
  const infiniteStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(encoder.encode("data: tick\n\n"));
    },
    cancel() {
      closedOnBreak = true;
    },
  });
  for await (const event of parseSseStream(infiniteStream)) {
    assert.equal(event.data, "tick");
    break;
  }
  assert.equal(closedOnBreak, true);
});

test("EeveeClient sends bearer auth, maps ApiError, validates payloads, and streams project state, summaries, and router", async () => {
  const sampleState = {
    projectId: "demo",
    seq: 4,
    router: { activity: "idle" as const },
    today: [{ date: "2026-12-11", revision: 3, nodeCount: 2, openTodos: 1, updatedAt: 1 }],
    tickets: [
      {
        id: "tk-0a1b2c3d",
        title: "Fix login",
        todos: [],
        status: "running" as const,
        run: { n: 1 },
        activeTasks: 0,
        failedTasks: 0,
        createdAt: 1,
        updatedAt: 1,
        revision: 1,
      },
    ],
    inbox: [makeSampleInboxItem({ ticketId: "tk-0a1b2c3d" })],
  };
  const sampleEvent = {
    seq: 5,
    v: 1,
    at: 2,
    type: "progress.set" as const,
    ticketId: "tk-0a1b2c3d",
    run: 1,
    data: { text: "Halfway" },
  };
  const sampleMemoryPulse = {
    leafCount: 12,
    nodeCount: 20,
    pendingLeaves: 1,
    pendingMerges: 0,
    viewId: 9,
    inFlight: 1,
    retrying: 0,
    failing: false,
  };
  const sampleSummary = {
    projectId: "demo",
    routerActivity: "idle" as const,
    runningTicketCount: 1,
    pendingInboxCount: 1,
    failedCount: 0,
  };
  const readiness = {
    ready: false,
    issues: [{ code: "missing_model", message: "No router model", area: "router_model" as const }],
  };
  const entriesPage = {
    entries: [
      { id: 2, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
    ],
    nextCursor: "eyJhZnRlciI6Mn0",
  };

  const requests: {
    url: string;
    method: string;
    auth?: string;
    headers: Headers;
    body?: string;
  }[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173/",
    fetch: async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization") ?? undefined,
        headers,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (url.endsWith("/health")) {
        return Response.json({
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          engineVersion: "0.0.1",
          pid: 42,
        });
      }
      if (url.endsWith("/ready")) {
        return Response.json(readiness);
      }
      if (url.endsWith("/projects/missing")) {
        return Response.json(
          {
            code: "project_not_found",
            message: "Unknown project",
            retryable: false,
            detail: "missing",
          },
          { status: 404 },
        );
      }
      if (url.endsWith("/projects/plain-500")) {
        return new Response("upstream broke", { status: 502, statusText: "Bad Gateway" });
      }
      if (url.endsWith("/projects/invalid-payload")) {
        return Response.json({ project: { id: "bad!" } }, { status: 200 });
      }
      if (url.endsWith("/projects/demo/state")) {
        return Response.json(sampleState);
      }
      if (url.includes("/projects/demo/events")) {
        return sseResponse([
          `id: 4\nevent: snapshot\ndata: ${JSON.stringify({ seq: 4, state: sampleState })}\n\n`,
          `id: 5\nevent: event\ndata: ${JSON.stringify(sampleEvent)}\n\n`,
          `event: live\ndata: ${JSON.stringify({ router: { activity: "running" } })}\n\n`,
          `event: memory\ndata: ${JSON.stringify({ memory: sampleMemoryPulse })}\n\n`,
          `event: removed\ndata: ${JSON.stringify({ projectId: "demo" })}\n\n`,
          `id: 6\nevent: event\ndata: ${JSON.stringify(sampleEvent)}\n\n`,
        ]);
      }
      if (url.endsWith("/projects/summary/stream")) {
        return sseResponse([
          `event: snapshot\ndata: ${JSON.stringify({ summaries: { demo: sampleSummary } })}\n\n`,
          `event: summary\ndata: ${JSON.stringify({ projectId: "p2", summary: { ...sampleSummary, projectId: "p2" } })}\n\n`,
          `event: removed\ndata: ${JSON.stringify({ projectId: "demo" })}\n\n`,
          `event: end\ndata: ${JSON.stringify({ reason: "closed" })}\n\n`,
          `event: summary\ndata: ${JSON.stringify({ projectId: "ignored", summary: sampleSummary })}\n\n`,
        ]);
      }
      if (
        url.endsWith("/projects/demo/router/messages") ||
        url.endsWith("/projects/demo/router/pause") ||
        url.endsWith("/projects/demo/router/retry") ||
        url.endsWith("/projects/demo/router/compact")
      ) {
        return Response.json({ ok: true });
      }
      if (url.includes("/projects/demo/router/entries")) {
        return Response.json(entriesPage);
      }
      if (url.includes("/projects/demo/router/stream")) {
        const snapshot = {
          view: {
            conversation: { id: 1 },
            entries: [
              {
                id: 1,
                conversationId: 1,
                kind: "pi.user",
                model: [{ role: "user", content: "hi" }],
              },
            ],
            docs: { "pi.live": {} },
          },
        };
        const patch1 = {
          ops: [
            [
              "s",
              ["docs", "pi.live", "generation"],
              {
                attempt: 1,
                message: { role: "assistant", content: [{ type: "text", text: "Hel" }] },
              },
            ],
          ],
          retired: false,
        };
        const patch2 = {
          ops: [["a", ["docs", "pi.live", "generation", "message", "content", 0, "text"], "lo"]],
          retired: false,
        };
        const patch3 = {
          ops: [
            ["p", ["entries"], 1, 0, [{ id: 2, conversationId: 1, kind: "pi.assistant" }]],
            ["d", ["docs", "pi.live", "generation"]],
          ],
          retired: false,
        };
        return sseResponse([
          `id: 1\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`,
          `event: patch\ndata: ${JSON.stringify(patch1)}\n\n`,
          `event: patch\ndata: ${JSON.stringify(patch2)}\n\n`,
          `id: 2\nevent: patch\ndata: ${JSON.stringify(patch3)}\n\n`,
          `event: failed\ndata: ${JSON.stringify({ message: "temporary" })}\n\n`,
          `event: end\ndata: ${JSON.stringify({ reason: "ended" })}\n\n`,
        ]);
      }
      if (url.includes("/projects/unsafe/router/stream")) {
        const snapshot = { view: { conversation: { id: 1 }, entries: [], docs: {} } };
        const badPatch = {
          ops: [["s", ["__proto__", "polluted"], true]],
          retired: false,
        };
        return sseResponse([
          `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`,
          `event: patch\ndata: ${JSON.stringify(badPatch)}\n\n`,
        ]);
      }
      return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
    },
  });

  const health = await client.health();
  assert.equal(health.ok, true);

  assert.deepEqual(await client.ready(), readiness);

  await assert.rejects(
    client.getProject("missing"),
    (error: unknown) =>
      error instanceof EeveeApiError &&
      error.status === 404 &&
      error.error.code === "project_not_found" &&
      error.error.retryable === false &&
      error.error.detail === "missing",
  );

  await assert.rejects(
    client.getProject("plain-500"),
    (error: unknown) =>
      error instanceof EeveeApiError &&
      error.status === 502 &&
      error.error.code === "http_error" &&
      error.error.detail === "upstream broke",
  );

  await assert.rejects(client.getProject("invalid-payload"), SchemaValidationError);

  assert.deepEqual(await client.getProjectState("demo"), sampleState);

  const stateEvents: ProjectEventsStreamEvent[] = [];
  for await (const event of client.streamProjectEvents("demo", { after: 3 })) {
    stateEvents.push(event);
  }
  assert.equal(new URL(requests.at(-1)?.url ?? "").searchParams.get("after"), "3");
  assert.deepEqual(stateEvents, [
    { type: "snapshot", seq: 4, state: sampleState },
    { type: "event", event: sampleEvent },
    { type: "live", router: { activity: "running" } },
    { type: "memory", memory: sampleMemoryPulse },
    { type: "removed", projectId: "demo" },
  ]);

  const summaryEvents: ProjectSummariesStreamEvent[] = [];
  for await (const event of client.streamProjectSummaries()) {
    summaryEvents.push(event);
  }
  assert.deepEqual(summaryEvents, [
    { type: "snapshot", summaries: { demo: sampleSummary } },
    { type: "summary", projectId: "p2", summary: { ...sampleSummary, projectId: "p2" } },
    { type: "removed", projectId: "demo" },
    { type: "end", reason: "closed" },
  ]);

  assert.deepEqual(await client.sendRouterMessage("demo", { text: "hello" }), { ok: true });
  assert.equal(requests.at(-1)?.body, JSON.stringify({ text: "hello" }));
  assert.deepEqual(await client.pauseRouter("demo"), { ok: true });
  assert.deepEqual(await client.retryRouter("demo"), { ok: true });
  assert.deepEqual(await client.compactRouter("demo", { instructions: "keep goals" }), {
    ok: true,
  });
  assert.equal(requests.at(-1)?.body, JSON.stringify({ instructions: "keep goals" }));

  const listed = await client.listRouterEntries("demo", {
    order: "ascending",
    limit: 20,
    minEntryId: 1,
    maxEntryId: 50,
    cursor: "abc",
  });
  assert.deepEqual(listed, entriesPage);
  const listUrl = new URL(requests.at(-1)?.url ?? "");
  assert.equal(listUrl.pathname, "/api/projects/demo/router/entries");
  assert.equal(listUrl.searchParams.get("order"), "ascending");
  assert.equal(listUrl.searchParams.get("limit"), "20");
  assert.equal(listUrl.searchParams.get("minEntryId"), "1");
  assert.equal(listUrl.searchParams.get("maxEntryId"), "50");
  assert.equal(listUrl.searchParams.get("cursor"), "abc");

  const convEvents: ConversationStreamEvent[] = [];
  for await (const event of client.streamRouter("demo", {
    from: 1,
    min: 10,
    max: 20,
    lastEventId: "4",
  })) {
    convEvents.push(event);
  }
  assert.equal(requests.at(-1)?.headers.get("last-event-id"), "4");
  assert.equal(convEvents.length, 6);
  assert.equal(convEvents[0]?.type, "snapshot");
  if (convEvents[0]?.type === "snapshot") {
    assert.equal(convEvents[0].eventId, "1");
    assert.deepEqual(convEvents[0].view.docs["pi.live"], {});
    assert.equal(convEvents[0].view.entries.length, 1);
  }
  assert.equal(convEvents[2]?.type, "patch");
  if (convEvents[2]?.type === "patch") {
    const parsedLive = parseConversationView(convEvents[2].view);
    assert.equal(parsedLive.live.partialText, "Hello");
  }
  assert.equal(convEvents[3]?.type, "patch");
  if (convEvents[3]?.type === "patch") {
    assert.equal(convEvents[3].eventId, "2");
    assert.equal(convEvents[3].view.entries.length, 2);
    assert.equal(parseConversationView(convEvents[3].view).live.partialText, "");
  }
  assert.deepEqual(convEvents[4], { type: "failed", message: "temporary" });
  assert.deepEqual(convEvents[5], { type: "end", reason: "ended" });

  await assert.rejects(async () => {
    for await (const _ of client.streamRouter("unsafe")) {
    }
  }, /unsafe path segment|__proto__/);
});

test("protocol schemas and EeveeClient methods validate providers, auth, models, mcp, settings, config, and projects", async () => {
  assert.equal(compile(AuthTypeSchema).check("oauth"), true);
  assert.equal(compile(AuthTypeSchema).check("magic"), false);

  const providerSummary = {
    id: "anthropic",
    name: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    authMethods: {
      apiKey: true,
      apiKeyLogin: true,
      oauth: true,
      oauthName: "Anthropic OAuth",
      oauthLabel: "Sign in with Claude",
    },
    configured: true,
    authType: "oauth" as const,
    authSource: "OAuth",
    modelCount: 3,
  };
  assert.equal(compile(ProviderSummarySchema).check(providerSummary), true);
  assert.equal(compile(ListProvidersResponseSchema).check({ providers: [providerSummary] }), true);
  assert.equal(
    compile(SetApiKeyRequestSchema).check({ key: "sk-123", env: { REGION: "us" } }),
    true,
  );
  assert.equal(compile(StartLoginRequestSchema).check({ type: "oauth" }), true);
  assert.equal(
    compile(StartLoginResponseSchema).check({
      sessionId: "s1",
      providerId: "anthropic",
      type: "oauth",
    }),
    true,
  );
  assert.equal(compile(LoginInputRequestSchema).check({ promptId: "p1", value: "code-1" }), true);
  assert.equal(
    compile(LoginAuthEventSchema).check({
      type: "auth_url",
      url: "https://example.com/auth",
      instructions: "Visit URL",
    }),
    true,
  );
  assert.equal(
    compile(LoginAuthEventSchema).check({
      type: "device_code",
      userCode: "ABCD",
      verificationUri: "https://example.com/device",
    }),
    true,
  );
  assert.equal(
    compile(LoginPromptEventSchema).check({
      promptId: "p1",
      type: "select",
      message: "Choose mode",
      options: [{ id: "pro", label: "Pro" }],
    }),
    true,
  );
  assert.equal(
    compile(LoginCompleteEventSchema).check({ providerId: "anthropic", type: "oauth" }),
    true,
  );
  assert.equal(
    compile(LoginErrorEventSchema).check({ code: "login_failed", message: "Denied" }),
    true,
  );

  const modelInfo = {
    provider: "anthropic",
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    api: "anthropic-messages",
    reasoning: true,
    contextWindow: 200_000,
    maxTokens: 16_384,
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    available: true,
  };
  assert.equal(compile(ModelInfoSchema).check(modelInfo), true);
  assert.equal(compile(ListModelsResponseSchema).check({ models: [modelInfo] }), true);
  assert.equal(
    compile(RefreshModelsRequestSchema).check({ providers: ["openrouter"], force: true }),
    true,
  );
  assert.equal(
    compile(RefreshModelsResponseSchema).check({
      refreshed: true,
      errors: { broken: "timeout" },
    }),
    true,
  );

  const profile = {
    id: "fast",
    model: { provider: "anthropic", modelId: "claude-opus-4-6", thinkingLevel: "low" as const },
    description: "Fast reasoning profile",
  };
  const profilesDoc = { profiles: [profile], notes: "Default to fast for summaries." };
  assert.equal(compile(ModelProfileSchema).check(profile), true);
  assert.equal(compile(ModelProfilesDocumentSchema).check(profilesDoc), true);

  const mcpSnapshot = {
    name: "docs",
    status: "connected" as const,
    enabled: true,
    description: "Docs server",
    instructions: "Use carefully",
    toolCount: 2,
  };
  const mcpState = {
    servers: { docs: { command: "docs-mcp", exposure: "direct" as const } },
    status: [mcpSnapshot],
  };
  assert.equal(compile(McpServerSnapshotSchema).check(mcpSnapshot), true);
  assert.equal(compile(McpStateResponseSchema).check(mcpState), true);
  assert.equal(compile(PutMcpConfigRequestSchema).check({ servers: mcpState.servers }), true);
  assert.equal(
    compile(UpsertMcpServerRequestSchema).check({ config: { command: "docs-mcp" } }),
    true,
  );
  assert.equal(compile(ReconnectMcpRequestSchema).check({ server: "docs" }), true);
  assert.equal(compile(ReconnectMcpResponseSchema).check({ status: [mcpSnapshot] }), true);

  const settings = {
    backgroundAfterMs: 15_000,
    routerContextTokens: 64_000,
    models: { router: { provider: "anthropic", modelId: "claude-opus-4-6" } },
  };
  const bundle = {
    version: 1 as const,
    settings,
    modelProfiles: profilesDoc,
    mcpServers: mcpState.servers,
    modelsConfig: { providers: {} },
  };
  assert.equal(compile(EngineSettingsSchema).check(settings), true);
  assert.equal(compile(ConfigBundleSchema).check(bundle), true);
  assert.equal(compile(ConfigBundleSchema).check({ ...bundle, version: 2 }), false);

  assert.equal(
    compile(UpdateProjectRequestSchema).check({
      title: "New Title",
      workspaces: ["/tmp/ws1"],
      memory: null,
      merge: true,
    }),
    true,
  );
  assert.equal(compile(DeleteProjectResponseSchema).check({ ok: true, id: "demo" }), true);
  assert.equal(
    compile(ProjectMemoryResponseSchema).check({ projectId: "demo", memory: null }),
    true,
  );
  assert.equal(compile(PutProjectMemoryRequestSchema).check({ memory: "Use strict TS" }), true);

  const usageMetric = {
    input: 100,
    output: 50,
    cacheRead: 10,
    cacheWrite: 5,
    cacheWrite1h: 2,
    reasoning: 20,
    totalTokens: 150,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
  };
  const usageState = { models: { "anthropic/claude-opus-4-6": usageMetric }, tools: {} };
  assert.equal(compile(UsageMetricsSchema).check(usageMetric), true);
  assert.equal(compile(UsageStateSchema).check(usageState), true);
  assert.equal(
    compile(ProjectUsageResponseSchema).check({ projectId: "demo", usage: usageState }),
    true,
  );

  const project = {
    id: "demo",
    title: "Updated Demo",
    workspaces: ["/tmp/demo"],
    createdAt: 1,
    updatedAt: 2,
  };

  const calls: { url: string; method: string; body?: string }[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({
        url,
        method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (url.endsWith("/providers")) return Response.json({ providers: [providerSummary] });
      if (url.endsWith("/providers/anthropic/auth/api-key")) return Response.json({ ok: true });
      if (url.endsWith("/providers/anthropic/auth")) return Response.json({ ok: true });
      if (url.endsWith("/providers/anthropic/auth/login")) {
        return Response.json(
          { sessionId: "sid-1", providerId: "anthropic", type: "oauth" },
          { status: 201 },
        );
      }
      if (url.endsWith("/providers/anthropic/auth/login/sid-1/stream")) {
        return sseResponse([
          `event: auth\ndata: ${JSON.stringify({ type: "auth_url", url: "https://example.com" })}\n\n`,
          `event: prompt\ndata: ${JSON.stringify({ promptId: "p1", type: "manual_code", message: "Paste code" })}\n\n`,
          `event: complete\ndata: ${JSON.stringify({ providerId: "anthropic", type: "oauth" })}\n\n`,
        ]);
      }
      if (url.endsWith("/providers/anthropic/auth/login/sid-1/input")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/providers/anthropic/auth/login/sid-1/cancel")) {
        return Response.json({ ok: true });
      }
      if (url.includes("/models/refresh")) {
        return Response.json({ refreshed: true, errors: {} });
      }
      if (url.endsWith("/models/profiles")) return Response.json(profilesDoc);
      if (url.includes("/models")) return Response.json({ models: [modelInfo] });
      if (url.endsWith("/mcp/reconnect")) return Response.json({ status: [mcpSnapshot] });
      if (url.includes("/mcp/servers/docs") || url.endsWith("/mcp")) return Response.json(mcpState);
      if (url.endsWith("/settings")) return Response.json(settings);
      if (url.endsWith("/config/export") || url.endsWith("/config/import")) {
        return Response.json(bundle);
      }
      if (url.endsWith("/projects/demo/memory")) {
        return Response.json({ projectId: "demo", memory: "Use strict TS" });
      }
      if (url.endsWith("/projects/demo/usage")) {
        return Response.json({ projectId: "demo", usage: usageState });
      }
      if (url.endsWith("/projects/demo") && method === "PATCH") {
        return Response.json({ project });
      }
      if (url.endsWith("/projects/demo") && method === "DELETE") {
        return Response.json({ ok: true, id: "demo" });
      }
      return Response.json({ code: "not_found", message: "Missing" }, { status: 404 });
    },
  });

  assert.equal((await client.listProviders()).providers[0]?.id, "anthropic");
  assert.deepEqual(await client.setProviderApiKey("anthropic", { key: "sk-1" }), { ok: true });
  assert.deepEqual(await client.logoutProvider("anthropic"), { ok: true });
  assert.equal(
    (await client.startProviderLogin("anthropic", { type: "oauth" })).sessionId,
    "sid-1",
  );
  const loginEvents: LoginStreamEvent[] = [];
  for await (const evt of client.streamLoginSession("anthropic", "sid-1")) {
    loginEvents.push(evt);
  }
  assert.deepEqual(
    loginEvents.map((e) => e.type),
    ["auth", "prompt", "complete"],
  );
  assert.deepEqual(
    await client.submitLoginInput("anthropic", "sid-1", { promptId: "p1", value: "abc" }),
    { ok: true },
  );
  assert.deepEqual(await client.cancelLoginSession("anthropic", "sid-1"), { ok: true });

  const modelsRes = await client.listModels({ provider: "anthropic", available: true });
  assert.equal(modelsRes.models.length, 1);
  assert.ok(calls.at(-1)?.url.includes("provider=anthropic&available=true"));
  assert.equal(
    (await client.refreshModels({ providers: ["openrouter"], force: true })).refreshed,
    true,
  );
  assert.deepEqual(await client.getModelProfiles(), profilesDoc);
  assert.deepEqual(await client.putModelProfiles(profilesDoc), profilesDoc);

  assert.deepEqual(await client.getMcpState(), mcpState);
  assert.deepEqual(await client.putMcpConfig({ servers: mcpState.servers }), mcpState);
  assert.deepEqual(
    await client.upsertMcpServer("docs", { config: { command: "docs-mcp" } }),
    mcpState,
  );
  assert.deepEqual(await client.deleteMcpServer("docs"), mcpState);
  assert.deepEqual(await client.reconnectMcp({ server: "docs" }), { status: [mcpSnapshot] });

  assert.deepEqual(await client.getSettings(), settings);
  assert.deepEqual(await client.patchSettings({ backgroundAfterMs: 15_000 }), settings);
  assert.deepEqual(await client.putSettings(settings), settings);
  assert.deepEqual(await client.exportConfig(), bundle);
  assert.deepEqual(await client.importConfig(bundle), bundle);

  assert.deepEqual(await client.updateProject("demo", { title: "Updated Demo" }), { project });
  assert.deepEqual(await client.deleteProject("demo"), { ok: true, id: "demo" });
  assert.deepEqual(await client.getProjectMemory("demo"), {
    projectId: "demo",
    memory: "Use strict TS",
  });
  assert.deepEqual(await client.putProjectMemory("demo", { memory: "Use strict TS" }), {
    projectId: "demo",
    memory: "Use strict TS",
  });
  assert.deepEqual(await client.getProjectUsage("demo"), {
    projectId: "demo",
    usage: usageState,
  });
});

test("model management schemas and client methods preserve typed payloads and escaped model ids", async () => {
  const thinkingLevels = {
    off: { enabled: true, mappedTo: "none" },
    minimal: { enabled: true },
    low: { enabled: true },
    medium: { enabled: true },
    high: { enabled: true },
    xhigh: { enabled: true },
    max: { enabled: false },
  };
  assert.equal(compile(ThinkingLevelConfigSchema).check(thinkingLevels), true);
  assert.equal(
    compile(ModelsConfigDiagnosticSchema).check({ path: "providers.x", message: "bad", line: 1 }),
    true,
  );
  assert.equal(compile(CompatFieldInfoSchema).check({ key: "store", kind: "boolean" }), true);
  assert.equal(
    compile(UpsertProviderRequestSchema).check({
      id: "custom",
      baseUrl: "http://localhost:1234/v1",
      apiKey: null,
      compat: { supportsUsage: true },
    }),
    true,
  );
  assert.equal(
    compile(UpsertProviderModelRequestSchema).check({
      id: "vendor/model",
      thinkingLevels,
      input: ["text", "image"],
      contextWindow: 0,
    }),
    true,
  );
  assert.equal(compile(ProbeProviderRequestSchema).check({ authHeader: true }), true);
  assert.equal(compile(BuiltinModelMatchRequestSchema).check({ limit: 51 }), false);
  assert.equal(compile(SmokeTestModelRequestSchema).check({ timeoutMs: 999 }), false);

  const summary = {
    id: "custom",
    name: "Custom",
    baseUrl: "http://localhost:1234/v1",
    authMethods: { apiKey: true, apiKeyLogin: true, oauth: false },
    configured: true,
    authType: "api_key" as const,
    modelCount: 1,
    kind: "custom" as const,
    hasConfigOverride: true,
    customModelCount: 1,
    overrideCount: 0,
  };
  const detailModel = {
    provider: "custom",
    id: "vendor/model",
    name: "Vendor Model",
    api: "openai-responses",
    baseUrl: "http://localhost:1234/v1",
    reasoning: true,
    input: ["text"],
    contextWindow: 1000,
    maxTokens: 100,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    available: true,
    isCustom: true,
    isBuiltin: false,
    hasOverride: false,
    supportedThinkingLevels: ["off", "high", "xhigh"],
    thinkingLevels,
    compat: { supportsUsage: true },
  };
  const provider = {
    ...summary,
    config: { hasApiKey: true, apiKeyRef: "$CUSTOM_KEY" },
    models: [detailModel],
  };
  const detail = { provider };
  const catalog = {
    providers: [
      {
        id: "openai",
        name: "OpenAI",
        apis: ["openai-responses"],
        modelCount: 1,
        configured: false,
        hasConfigOverride: false,
        authMethods: { apiKey: true, apiKeyLogin: true, oauth: false },
      },
    ],
    supportedApis: ["openai-responses"],
    compatSchemas: { "openai-responses": [{ key: "store", kind: "boolean" }] },
  };
  const probe = {
    ok: true,
    catalogUrl: "http://localhost:1234/v1/models",
    models: [{ id: "vendor/model", exists: true }],
    truncated: false,
  };
  const match = {
    candidates: [
      {
        providerId: "openai",
        modelId: "gpt-test",
        name: "GPT Test",
        api: "openai-responses",
        reasoning: true,
        contextWindow: 1000,
        maxTokens: 100,
        input: ["text"],
        tier: "fuzzy",
        diffs: [
          {
            field: "name",
            applicable: true,
            checked: false,
            same: false,
            currentText: "Vendor Model",
            referenceText: "GPT Test",
            value: "GPT Test",
          },
        ],
      },
    ],
  };
  const smoke = {
    ok: true,
    totalMs: 12,
    sawReasoning: false,
    sawToolCall: false,
    usage: { input: 2, output: 1, totalTokens: 3 },
    replyPreview: "OK",
  };
  const reload = { reloaded: true, providerCount: 1, modelCount: 1, diagnostics: [] };

  assert.equal(compile(ModelDetailSchema).check(detailModel), true);
  assert.equal(compile(ProviderDetailResponseSchema).check(detail), true);
  assert.equal(compile(ProviderCatalogResponseSchema).check(catalog), true);
  assert.equal(compile(ProbeProviderResponseSchema).check(probe), true);
  assert.equal(compile(ImportProviderModelsRequestSchema).check({ models: [{ id: "a/b" }] }), true);
  assert.equal(compile(ImportProviderModelsResponseSchema).check({ imported: 1, provider }), true);
  assert.equal(compile(BuiltinModelMatchResponseSchema).check(match), true);
  assert.equal(compile(SmokeTestModelResponseSchema).check(smoke), true);
  assert.equal(compile(ReloadModelsResponseSchema).check(reload), true);

  const calls: { method: string; pathname: string; body?: string }[] = [];
  const client = new EeveeClient({
    baseUrl: "http://localhost:4173",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({
        method,
        pathname: url.pathname,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url.pathname === "/api/providers/catalog") return Response.json(catalog);
      if (url.pathname === "/api/providers/probe") return Response.json(probe);
      if (url.pathname.endsWith("/probe")) return Response.json(probe);
      if (url.pathname.endsWith("/models/import")) {
        return Response.json({ imported: 1, provider });
      }
      if (url.pathname.endsWith("/builtin-match")) return Response.json(match);
      if (url.pathname.endsWith("/test")) return Response.json(smoke);
      if (url.pathname === "/api/models/reload") return Response.json(reload);
      if (url.pathname === "/api/providers" && method === "POST") return Response.json(detail);
      if (url.pathname === "/api/providers/custom" && method === "DELETE") {
        return Response.json({ ok: true });
      }
      return Response.json(detail);
    },
  });

  assert.deepEqual(await client.getProviderCatalog(), catalog);
  assert.deepEqual(await client.getProviderDetail("custom"), detail);
  assert.deepEqual(await client.createProvider({ id: "custom" }), detail);
  assert.deepEqual(await client.updateProvider("custom", { name: "Custom" }), detail);
  assert.deepEqual(await client.deleteProvider("custom"), { ok: true });
  assert.deepEqual(await client.createProviderModel("custom", { id: "vendor/model" }), detail);
  await client.updateProviderModel("custom", "vendor/model", { name: "Vendor Model" });
  assert.equal(calls.at(-1)?.pathname, "/api/providers/custom/models/vendor%2Fmodel");
  await client.deleteProviderModel("custom", "vendor/model");
  assert.equal(calls.at(-1)?.pathname, "/api/providers/custom/models/vendor%2Fmodel");
  assert.deepEqual(await client.probeDraftProvider({ baseUrl: "http://localhost:1234/v1" }), probe);
  assert.deepEqual(await client.probeProvider("custom"), probe);
  assert.deepEqual(
    await client.importProviderModels("custom", { models: [{ id: "vendor/model" }] }),
    { imported: 1, provider },
  );
  assert.deepEqual(await client.matchBuiltinModel("custom", "vendor/model"), match);
  assert.equal(calls.at(-1)?.pathname, "/api/providers/custom/models/vendor%2Fmodel/builtin-match");
  assert.deepEqual(await client.testProviderModel("custom", "vendor/model"), smoke);
  assert.equal(calls.at(-1)?.pathname, "/api/providers/custom/models/vendor%2Fmodel/test");
  assert.deepEqual(await client.reloadModels(), reload);
});

test("Skills, MCP logs, and scoped mcp()/skills() clients dispatch global and project routes", async () => {
  const checkMode = compile(SkillTriggerModeSchema);
  assert.equal(checkMode.check("model"), true);
  assert.equal(checkMode.check("user"), true);
  assert.equal(checkMode.check("disabled"), true);
  assert.equal(checkMode.check("auto"), false);

  assert.equal(compile(SkillPolicyMapSchema).check({ pdf: "user", lint: "disabled" }), true);
  assert.equal(compile(SkillPolicyMapSchema).check({ pdf: "invalid" }), false);

  const diagnostic = {
    type: "warning" as const,
    message: "Name warning",
    path: "/ws/.agents/skills/pdf/SKILL.md",
    skillName: "pdf",
  };
  assert.equal(compile(SkillDiagnosticSchema).check(diagnostic), true);

  const skillEntry = {
    name: "pdf",
    description: "PDF tools",
    path: "/ws/.agents/skills/pdf/SKILL.md",
    baseDir: "/ws/.agents/skills/pdf",
    source: "workspace" as const,
    workspace: "/ws",
    disableModelInvocation: false,
    defaultMode: "model" as const,
    effectiveMode: "user" as const,
    globalOverride: "disabled" as const,
    projectOverride: "user" as const,
  };
  assert.equal(compile(SkillEntrySchema).check(skillEntry), true);

  const skillsList = {
    skills: [skillEntry],
    diagnostics: [diagnostic],
    globalPolicy: { pdf: "disabled" as const },
    projectPolicy: { pdf: "user" as const },
  };
  assert.equal(compile(SkillsListResponseSchema).check(skillsList), true);
  assert.equal(compile(PutSkillsPolicyRequestSchema).check({ policy: null }), true);

  for (const status of [
    "idle",
    "connecting",
    "connected",
    "auth_required",
    "degraded",
    "disconnected",
    "failed",
    "disabled",
    "closed",
  ]) {
    assert.equal(compile(McpServerStatusSchema).check(status), true);
  }
  assert.equal(compile(McpExposureSchema).check("direct"), true);
  assert.equal(compile(McpServerRolesSchema).check({ router: true, worker: false }), true);
  assert.equal(
    compile(McpServerToolSummarySchema).check({
      name: "search",
      description: "Search docs",
      exposure: "hidden",
    }),
    true,
  );

  const extendedSnapshot = {
    name: "remote",
    status: "auth_required" as const,
    enabled: true,
    toolCount: 1,
    transport: "http" as const,
    roles: { router: true, worker: false },
    exposure: "direct" as const,
    hasResources: true,
    authRequired: true,
    tools: [{ name: "query", exposure: "direct" as const }],
    recentLogs: ["2026-01-01T00:00:00Z [stderr] hello"],
    scope: "override" as const,
  };
  assert.equal(compile(McpServerSnapshotSchema).check(extendedSnapshot), true);

  const logsResp = {
    server: "remote",
    lines: ["line1", "line2"],
    logPath: "/tmp/eevee/logs/mcp.log",
  };
  assert.equal(compile(McpLogsResponseSchema).check(logsResp), true);
  const globalMcpState = {
    servers: { docs: { command: "docs-mcp", exposure: "direct" as const } },
    status: [{ name: "docs", status: "connected" as const, enabled: true, toolCount: 1 }],
  };
  const projectMcpState = {
    globalServers: globalMcpState.servers,
    projectServers: { docs: { enabled: false } },
    effectiveServers: { docs: { command: "docs-mcp", exposure: "direct", enabled: false } },
    status: [{ name: "docs", status: "disabled" as const, enabled: false, toolCount: 1 }],
  };
  assert.equal(compile(ProjectMcpStateResponseSchema).check(projectMcpState), true);

  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input) => {
      const url = new URL(String(input));
      const apiPath = url.pathname.slice(4);
      if (apiPath === "/mcp" || apiPath === "/mcp/servers/srv%20a") {
        return Response.json(globalMcpState);
      }
      if (apiPath === "/mcp/reconnect" || apiPath === "/projects/proj%201/mcp/reconnect") {
        return Response.json({ status: globalMcpState.status });
      }
      if (apiPath === "/mcp/servers/srv%20a/logs") {
        return Response.json({ server: "srv a", lines: ["g1"] });
      }
      if (
        apiPath === "/projects/proj%201/mcp" ||
        apiPath === "/projects/proj%201/mcp/servers/srv%20a"
      ) {
        return Response.json(projectMcpState);
      }
      if (apiPath === "/projects/proj%201/mcp/servers/srv%20a/logs") {
        return Response.json({ server: "srv a", lines: ["p1"] });
      }
      if (
        apiPath === "/skills" ||
        apiPath === "/skills/policy" ||
        apiPath === "/projects/proj%201/skills" ||
        apiPath === "/projects/proj%201/skills/policy"
      ) {
        return Response.json(skillsList);
      }
      return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
    },
  });

  const globalMcp: ScopedMcpClient<McpStateResponse> = client.mcp();
  const projMcp: ScopedMcpClient<ProjectMcpStateResponse> = client.mcp("proj 1");
  const globalSkills: ScopedSkillsClient = client.skills();
  const projSkills: ScopedSkillsClient = client.skills("proj 1");

  assert.deepEqual(await globalMcp.getState(), globalMcpState);
  assert.deepEqual(await globalMcp.getLogs("srv a"), { server: "srv a", lines: ["g1"] });

  assert.deepEqual(await projMcp.getState(), projectMcpState);
  assert.deepEqual(await projMcp.getLogs("srv a"), { server: "srv a", lines: ["p1"] });

  assert.deepEqual(await globalSkills.list(), skillsList);
  assert.deepEqual(await projSkills.putPolicy({ policy: null }), skillsList);
});

test("conversation doc and Worker notice parsers, task helpers, and tightened MCP schemas behave accurately", () => {
  assert.deepEqual(THINKING_LEVELS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(MCP_EXPOSURES, ["direct", "deferred", "hidden"]);

  assert.equal(compile(ContentBlockSchema).check({ type: "text", text: "hi" }), true);
  assert.equal(
    compile(ContentBlockSchema).check({ type: "thinking", thinking: "hmm", redacted: false }),
    true,
  );
  assert.equal(
    compile(ContentBlockSchema).check({ type: "image", data: "YWJj", mimeType: "image/png" }),
    true,
  );
  assert.equal(
    compile(ContentBlockSchema).check({
      type: "toolCall",
      id: "c1",
      name: "read",
      arguments: { path: "a.ts" },
    }),
    true,
  );
  assert.equal(compile(ContentBlockSchema).check({ type: "video", url: "x" }), false);

  const liveDoc = {
    run: { taskId: 1, inputs: [2], turns: 3, first: 4 },
    generation: {
      attempt: 1,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "plan" },
          { type: "text", text: "ok" },
          { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } },
        ],
      },
      retry: { at: 100, error: "rate limit" },
    },
    tools: [
      {
        callId: "tc1",
        name: "bash",
        status: "running",
        output: "a\n",
        diagnostics: [{ severity: "info", message: "running" }],
      },
    ],
    runFailure: { taskId: 1, inputs: [2], reason: "model_error", detail: "500" },
  };
  assert.equal(compile(LiveDocPayloadSchema).check(liveDoc), true);
  assert.deepEqual(parseLiveDocPayload(liveDoc), liveDoc);
  assert.equal(parseLiveDocPayload(undefined), undefined);

  const submissionQueueDoc = {
    items: [
      { id: 1, mode: "steer", content: "redirect", onAbort: "keep" },
      { id: 2, mode: "followUp", content: [{ type: "text", text: "after" }] },
      { id: 3, mode: "write", entry: { kind: "pi.reset" } },
    ],
  };
  assert.equal(compile(SubmissionQueuePayloadSchema).check(submissionQueueDoc), true);
  assert.deepEqual(parseSubmissionQueuePayload(submissionQueueDoc), submissionQueueDoc);
  assert.equal(
    parseSubmissionQueuePayload({ items: [{ id: "bad", mode: "steer", content: "x" }] }),
    undefined,
  );

  const agentDoc = {
    model: { provider: "openai", modelId: "example-model" },
    thinkingLevel: "high",
    extensions: { add: ["ext-a"] },
    tools: ["read", "bash"],
    modelTools: { remove: ["bash"], add: ["mcp__x__y"] },
    cwd: "/ws",
    maxTurns: 10,
  };
  assert.equal(compile(AgentDocPayloadSchema).check(agentDoc), true);
  assert.deepEqual(parseAgentDocPayload(agentDoc), agentDoc);
  assert.equal(parseAgentDocPayload({ maxTurns: 0 }), undefined);

  const workerReport = {
    type: "ticket_report",
    ticketId: "tk-0a1b2c3d",
    status: "review",
    conversationId: 3,
    answerEntryId: 9,
  };
  const inboxAnsweredNotice = {
    type: "inbox_answered",
    inboxId: "inb-1",
    ticketId: "tk-0a1b2c3d",
    kind: "question",
    answers: ["yes"],
  };
  const inboxDismissedNotice = {
    type: "inbox_dismissed",
    inboxId: "inb-2",
    kind: "failure",
  };

  assert.equal(compile(TicketReportNoticeDataSchema).check(workerReport), true);
  const describedReport = { ...workerReport, title: "Docs", editedPaths: ["README.md"] };
  assert.deepEqual(parseNoticeData(describedReport), describedReport);
  assert.equal(compile(InboxAnsweredNoticeDataSchema).check(inboxAnsweredNotice), true);
  assert.equal(compile(InboxDismissedNoticeDataSchema).check(inboxDismissedNotice), true);
  for (const notice of [workerReport, inboxAnsweredNotice, inboxDismissedNotice]) {
    assert.equal(compile(NoticeDataSchema).check(notice), true);
    assert.deepEqual(parseNoticeData(notice), notice);
  }
  assert.equal(
    parseNoticeData({
      type: "worker_failed",
      workerId: "worker-a1b2c3",
      workerName: "builder",
      reason: "boom",
    }),
    undefined,
  );
  assert.equal(
    parseNoticeData({ type: "question_answered", questionId: "q1", answers: ["yes"] }),
    undefined,
  );
  assert.equal(
    parseNoticeData({ type: "ticket_report", ticketId: "tk-0a1b2c3d", conversationId: 3 }),
    undefined,
  );

  const taskNote = {
    taskId: "task-1",
    status: "completed",
    command: "npm test",
    exitCode: 0,
  };
  assert.equal(compile(TaskNotificationDataSchema).check(taskNote), true);
  assert.deepEqual(parseTaskNotificationData(taskNote), taskNote);

  assert.equal(TASK_FILTER_MAX_CONTEXT_LINES, 5);
  assert.equal(isActiveTaskStatus("queued"), true);
  assert.equal(isActiveTaskStatus("running"), true);
  assert.equal(isActiveTaskStatus("stopping"), true);
  assert.equal(isTerminalTaskStatus("queued"), false);
  for (const terminal of [
    "completed",
    "failed",
    "timed_out",
    "cancelled",
    "interrupted",
  ] as const) {
    assert.equal(isActiveTaskStatus(terminal), false);
    assert.equal(isTerminalTaskStatus(terminal), true);
  }

  const subMatcher = buildTaskLineMatcher("ERR");
  assert.equal(subMatcher("Fatal error occurred"), true);
  assert.equal(subMatcher("all good"), false);
  const regexMatcher = buildTaskLineMatcher("/fail-\\d+/gi");
  assert.equal(regexMatcher("FAIL-1"), true);
  assert.equal(regexMatcher("fail-2"), true);
  assert.throws(() => buildTaskLineMatcher(""), /must not be empty/);
  assert.throws(() => buildTaskLineMatcher("/[unclosed/"), /Invalid filter regular expression/);

  assert.equal(compile(McpStdioServerConfigSchema).check({ command: "npx" }), true);
  assert.equal(
    compile(McpHttpServerConfigSchema).check({ type: "http", url: "http://127.0.0.1:8080/mcp" }),
    true,
  );
  assert.equal(compile(McpServerConfigSchema).check({ enabled: false }), false);
  assert.equal(compile(McpServerOverrideSchema).check({ enabled: false }), true);
  assert.equal(compile(McpServerEntryInputSchema).check({ enabled: false }), true);
  assert.equal(
    compile(PutGlobalMcpConfigRequestSchema).check({ servers: { docs: { command: "docs-mcp" } } }),
    true,
  );
  assert.equal(compile(PutGlobalMcpConfigRequestSchema).check({ servers: { docs: {} } }), false);
  assert.equal(
    compile(UpsertGlobalMcpServerRequestSchema).check({
      config: { url: "https://docs.example/mcp" },
    }),
    true,
  );
  assert.equal(compile(UpsertGlobalMcpServerRequestSchema).check({ config: {} }), false);
  assert.equal(compile(PartialModelCostSchema).check({ output: 12.5 }), true);
  assert.equal(compile(PartialModelCostSchema).check({ extra: 1 }), false);
  assert.deepEqual(parseOptionalWithSchema(OkResponseSchema, { ok: true }), { ok: true });
  assert.equal(parseOptionalWithSchema(OkResponseSchema, { ok: false }), undefined);
});

test("DeltaOpSchema, shared query schemas, validateTaskReadOptions, mcp-codec, and provider-codec enforce contracts", () => {
  const checkOp = compile(DeltaOpSchema);
  assert.equal(checkOp.check(["r", { a: [1, "x", null, true] }]), true);
  assert.equal(checkOp.check(["s", ["docs", "pi.live", 0], { ok: true }]), true);
  assert.equal(checkOp.check(["d", ["docs", "pi.live"]]), true);
  assert.equal(checkOp.check(["a", ["docs", "text"], "hello"]), true);
  assert.equal(checkOp.check(["t", ["docs", "text"], 3]), true);
  assert.equal(checkOp.check(["p", [], 0, 1, [{ id: 1 }]]), true);
  assert.equal(checkOp.check(["m", ["entries"], [1, 0]]), true);
  assert.equal(checkOp.check(["s", [], "root"]), false);
  assert.equal(checkOp.check(["a", ["__proto__", "x"], "bad"]), false);
  assert.equal(checkOp.check(["m", ["k"], [0, 0]]), false);

  const checkEntriesQuery = compile(EntriesQuerySchema);
  assert.equal(
    checkEntriesQuery.check({ order: "descending", limit: 500, minEntryId: 1, cursor: "" }),
    true,
  );
  assert.equal(checkEntriesQuery.check({ limit: 501 }), false);

  assert.equal(compile(ListTasksQuerySchema).check({ status: "active", limit: 100 }), true);
  assert.equal(compile(ListTasksQuerySchema).check({ limit: 101 }), false);

  assert.equal(
    compile(StreamTaskQuerySchema).check({ mode: "tail", bytes: 1, sinceBytes: 0 }),
    true,
  );
  assert.equal(compile(StreamTaskQuerySchema).check({ bytes: 0 }), false);

  assert.equal(
    compile(ReadTaskQuerySchema).check({
      mode: "head",
      bytes: 256,
      sinceBytes: 0,
      endByte: 1024,
      filter: "err",
      contextLines: 5,
    }),
    true,
  );
  assert.equal(compile(ReadTaskQuerySchema).check({ filter: "" }), false);
  assert.equal(compile(ReadTaskQuerySchema).check({ contextLines: 6 }), false);

  assert.equal(compile(ModelsQuerySchema).check({ provider: "openai", available: true }), true);
  assert.equal(compile(WindowQuerySchema).check({ from: 1, min: 10, max: 50 }), true);

  assert.equal(validateTaskReadOptions({}), undefined);
  const matcher = validateTaskReadOptions({ filter: "/warn-\\d+/i", contextLines: 5 });
  assert.equal(matcher?.("WARN-7"), true);
  assert.throws(() => validateTaskReadOptions({ contextLines: 1 }), /contextLines requires filter/);
  assert.throws(
    () => validateTaskReadOptions({ filter: "ok", contextLines: 6 }),
    /Invalid contextLines/,
  );

  assert.equal(MCP_SERVER_NAME_RE.test("my-mcp_1"), true);
  assert.equal(DEFAULT_MCP_EXPOSURE, "direct");
  assert.equal(normalizeMcpExposure("bogus"), "direct");
  assert.equal(compile(McpServerRolesInputSchema).check({ router: false }), true);
  assert.equal(isMcpOverrideEntry({ enabled: false }), true);
  assert.equal(isMcpHttpConfig({ url: "https://x.test/mcp" }), true);
  assert.equal(isMcpStdioConfig({ command: "npx" }), true);
  assert.equal(
    mcpConnectionFieldsMatch(
      { command: "npx", args: ["-y", "srv"], env: { B: "2", A: "1" }, enabled: false },
      { command: "npx", args: ["-y", "srv"], env: { A: "1", B: "2" }, enabled: true },
    ),
    true,
  );

  assert.equal(validateProviderBaseUrl("https://x.test/v1"), undefined);
  assert.equal(validateProviderBaseUrl("file:///tmp/x"), "Base URL must use http or https");
  assert.equal(providerBaseUrlPlaceholder("anthropic-messages"), "https://api.anthropic.com");
  assert.equal(
    modelCatalogUrl(new URL("https://api.anthropic.com"), "anthropic-messages").toString(),
    "https://api.anthropic.com/v1/models",
  );
  assert.equal(
    describeProviderConnectionUrl("https://api.anthropic.com", "anthropic-messages"),
    "https://api.anthropic.com/v1/models",
  );
  assert.deepEqual(describeProviderConnectionNote("https://x.test/v1/v1", "openai-completions"), {
    text: "https://x.test/v1/v1/models",
    warning: true,
  });
  assert.equal(
    compile(ModelsConfigInputSchema).check({
      providers: {
        local: {
          baseUrl: "http://localhost:11434/v1",
          api: "openai-completions",
          models: [{ id: "qwen", contextWindow: 32000 }],
          modelOverrides: { "vendor/m": { cost: { input: 2 } } },
        },
      },
    }),
    true,
  );
  assert.equal(compile(ProviderConfigSchema).check({ oauth: "other" }), false);
  assert.equal(compile(ModelEntryConfigSchema).check({ id: "", contextWindow: 100 }), false);
  assert.equal(compile(ModelOverrideConfigSchema).check({ contextWindow: 0 }), false);
});

test("EeveeClient and createEeveeClient expose a single flat surface with scoped mcp and skills accessors", async () => {
  const options = {
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/health") {
        return Response.json({
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          engineVersion: "0.0.1",
        });
      }
      if (url.pathname === "/api/ready") {
        return Response.json({ ready: true, issues: [] });
      }
      if (url.pathname === "/api/projects") {
        return Response.json({ projects: [] });
      }
      if (url.pathname === "/api/providers") {
        return Response.json({ providers: [] });
      }
      if (url.pathname === "/api/projects/demo/router/entries") {
        return Response.json({ entries: [] });
      }
      if (url.pathname === "/api/projects/demo/inbox/inb-1/dismiss") {
        return Response.json({ item: makeSampleInboxItem({ status: "dismissed" }) });
      }
      return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
    },
  };

  const constructed = new EeveeClient(options);
  const created = createEeveeClient(options);

  assert.equal(constructed instanceof EeveeClient, true);
  for (const client of [constructed, created]) {
    for (const removed of ["settings", "projects", "router", "tickets", "inbox", "providers"]) {
      assert.equal(removed in client, false, `unexpected legacy namespace "${removed}"`);
    }
    assert.equal(client.listSkills, client.skills().list);
    assert.equal(client.putSkillsPolicy, client.skills().putPolicy);
    assert.equal(client.getMcpState, client.mcp().getState);

    const { health, ready, listProjects, listRouterEntries, dismissInbox, listProviders } = client;
    assert.equal((await health()).ok, true);
    assert.deepEqual(await ready(), { ready: true, issues: [] });
    assert.deepEqual(await listProjects(), { projects: [] });
    assert.deepEqual(await listRouterEntries("demo"), { entries: [] });
    assert.equal((await dismissInbox("demo", "inb-1")).item.status, "dismissed");
    assert.deepEqual(await listProviders(), { providers: [] });
  }
});

test("ListDirectoriesQuerySchema, ListDirectoriesResponseSchema, and client.listDirectories validate directory browsing payloads", async () => {
  const checkQuery = compile(ListDirectoriesQuerySchema);
  assert.equal(checkQuery.check({ path: "~/Projects", limit: 80 }), true);
  assert.equal(checkQuery.check({}), true);
  assert.equal(checkQuery.check({ limit: 0 }), false);
  assert.equal(checkQuery.check({ limit: 201 }), false);

  const sampleResponse = {
    resolvedDir: "/Users/dev/Projects",
    parentDir: "/Users/dev",
    exactDirectory: "/Users/dev/Projects",
    entries: [{ name: "Eevee", path: "/Users/dev/Projects/Eevee" }],
    roots: [
      { name: "~", path: "/Users/dev" },
      { name: "Projects", path: "/Users/dev/Projects" },
    ],
  };
  assert.equal(compile(ListDirectoriesResponseSchema).check(sampleResponse), true);
  assert.equal(
    compile(ListDirectoriesResponseSchema).check({
      ...sampleResponse,
      parentDir: null,
      exactDirectory: null,
    }),
    true,
  );
  assert.equal(
    compile(ListDirectoriesResponseSchema).check({
      ...sampleResponse,
      entries: [{ name: "", path: "/bad" }],
    }),
    false,
  );

  const requests: string[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(`${url.pathname}${url.search}`);
      return Response.json(sampleResponse);
    },
  });

  const res1 = await client.listDirectories();
  assert.deepEqual(res1, sampleResponse);
  assert.equal(requests[0], "/api/fs/directories");

  const res2 = await client.listDirectories({ path: "~/Projects", limit: 50 });
  assert.deepEqual(res2, sampleResponse);
  assert.equal(requests[1], "/api/fs/directories?path=%7E%2FProjects&limit=50");
});

test("client.searchProjectMemory sends order, paging, and tool filters and parses match offsets", async () => {
  const page = {
    projectId: "demo",
    query: "TS2322",
    order: "relevance",
    hits: [
      {
        id: 3,
        kind: "assistant",
        at: 1_700_000_000,
        snippet: "error TS2322",
        matches: [
          {
            term: "ts2322",
            entry: 9,
            field: "output",
            fieldOffset: 6,
            tool: "bash",
            offset: 40,
            length: 6,
          },
        ],
      },
    ],
    more: true,
    snapshot: 12,
    nextOffset: 1,
  };
  assert.equal(compile(MemorySearchResponseSchema).check(page), true);
  assert.equal(
    compile(MemorySearchResponseSchema).check({
      ...page,
      hits: [{ ...page.hits[0], matches: undefined }],
    }),
    false,
  );
  const requests: string[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input) => {
      const url = new URL(String(input));
      requests.push(`${url.pathname}${url.search}`);
      return Response.json(page);
    },
  });
  assert.deepEqual(
    await client.searchProjectMemory("demo", "TS2322", {
      order: "relevance",
      snapshot: 12,
      offset: 1,
      limit: 1,
      kind: "tool",
      tool: "bash",
    }),
    page,
  );
  assert.equal(
    requests[0],
    "/api/projects/demo/memory/search?q=TS2322&order=relevance&snapshot=12&offset=1&limit=1&kind=tool&tool=bash",
  );
});

test("context-budget helpers, ProjectEnvSchema, and EngineSettingsPatchSchema enforce contracts", () => {
  assert.equal(effectiveContextTokens(1_000_000, 400_000), 400_000);
  assert.equal(effectiveContextTokens(200_000, 400_000), 200_000 - 16_384);
  assert.equal(effectiveContextTokens(undefined, 400_000), 400_000);
  assert.equal(estimateTokens("hello world"), 3);
  assert.equal(estimateTokens("中文测试"), 4);

  const checkCreate = compile(CreateProjectRequestSchema);
  assert.equal(
    checkCreate.check({ workspaces: ["/ws"], env: { VALID_KEY_1: "ok", _PRIVATE: "1" } }),
    true,
  );
  assert.equal(checkCreate.check({ workspaces: ["/ws"], env: { "123BAD": "no" } }), false);

  const checkPatch = compile(EngineSettingsPatchSchema);
  assert.equal(
    checkPatch.check({
      models: { router: { provider: "anthropic", modelId: "example-router" }, worker: null },
      tools: null,
      merge: false,
      routerInstructions: null,
    }),
    true,
  );
});

test("redaction helpers classify references/headers, redact secrets, and merge without losing or persisting [REDACTED]", () => {
  const bracedApiKey = `${"$"}{API_KEY}`;
  const bracedOpenAiKey = `${"$"}{OPENAI_API_KEY}`;
  assert.equal(REDACTED_SECRET, "[REDACTED]");

  assert.equal(isSecretReference(""), true);
  assert.equal(isSecretReference("   "), true);
  assert.equal(isSecretReference(REDACTED_SECRET), true);
  assert.equal(isSecretReference(` ${REDACTED_SECRET} `), true);
  assert.equal(isSecretReference("$API_KEY"), true);
  assert.equal(isSecretReference(bracedApiKey), true);
  assert.equal(isSecretReference("!op read op://vault/key"), true);
  assert.equal(isSecretReference("sk-live-secret-123"), false);

  for (const sensitive of [
    "Authorization",
    "proxy-authorization",
    "Cookie",
    "Set-Cookie",
    "X-API-Key",
    "api-key",
    "X-Goog-Api-Key",
    "CF-AIG-Authorization",
    "X-Auth-Token",
    "X-Custom-Token",
    "X_Secret_Header",
    "My-Passwd",
    "X-Password",
    "X-Credential-Id",
    "auth",
  ]) {
    assert.equal(isSensitiveHeaderName(sensitive), true, `expected sensitive: ${sensitive}`);
  }
  for (const safe of [
    "Content-Type",
    "Accept",
    "User-Agent",
    "X-Request-Id",
    "X-Author",
    "X-Keyboard",
  ]) {
    assert.equal(isSensitiveHeaderName(safe), false, `expected non-sensitive: ${safe}`);
  }

  assert.equal(redactSecretValue(undefined), undefined);
  assert.equal(redactSecretValue("sk-secret"), REDACTED_SECRET);
  assert.equal(redactSecretValue("$OPENAI_API_KEY"), "$OPENAI_API_KEY");
  assert.equal(redactSecretValue(bracedOpenAiKey), bracedOpenAiKey);
  assert.equal(redactSecretValue("!pass openai"), "!pass openai");
  assert.equal(redactSecretValue(""), "");
  assert.equal(redactSecretValue(REDACTED_SECRET), REDACTED_SECRET);

  assert.equal(redactHeaders(undefined), undefined);
  assert.deepEqual(
    redactHeaders({
      Authorization: "Bearer sk-live",
      "X-API-Key": "$PROVIDER_KEY",
      "X-Custom-Secret": "!fetch-secret",
      "X-Empty-Token": "",
      "X-Already-Redacted-Key": REDACTED_SECRET,
      "Content-Type": "application/json",
      "X-Request-Id": "req-1",
    }),
    {
      Authorization: REDACTED_SECRET,
      "X-API-Key": "$PROVIDER_KEY",
      "X-Custom-Secret": "!fetch-secret",
      "X-Empty-Token": "",
      "X-Already-Redacted-Key": REDACTED_SECRET,
      "Content-Type": "application/json",
      "X-Request-Id": "req-1",
    },
  );

  assert.equal(redactEnvMap(undefined), undefined);
  assert.deepEqual(
    redactEnvMap({
      API_KEY: "literal-secret",
      REF: "$API_KEY",
      BRACED_REF: bracedApiKey,
      CMD_REF: "!security find-generic-password",
      EMPTY: "",
      ALREADY: REDACTED_SECRET,
    }),
    {
      API_KEY: REDACTED_SECRET,
      REF: "$API_KEY",
      BRACED_REF: bracedApiKey,
      CMD_REF: "!security find-generic-password",
      EMPTY: "",
      ALREADY: REDACTED_SECRET,
    },
  );

  assert.equal(resolveRedactedSecret(REDACTED_SECRET, "stored-secret"), "stored-secret");
  assert.equal(resolveRedactedSecret(REDACTED_SECRET, undefined), undefined);
  assert.equal(resolveRedactedSecret(REDACTED_SECRET, REDACTED_SECRET), undefined);
  assert.equal(resolveRedactedSecret("new-secret", "stored-secret"), "new-secret");
  assert.equal(resolveRedactedSecret("$NEW_ENV", "stored-secret"), "$NEW_ENV");
  assert.equal(resolveRedactedSecret(undefined, "stored-secret"), undefined);
  assert.equal(resolveRedactedSecret("", "stored-secret"), "");

  assert.equal(mergeRedactedRecord(undefined, { A: "1" }), undefined);
  assert.deepEqual(mergeRedactedRecord({}, { A: "1" }), {});
  assert.deepEqual(
    mergeRedactedRecord(
      {
        KEEP: REDACTED_SECRET,
        UNBACKED: REDACTED_SECRET,
        case_mismatch: REDACTED_SECRET,
        UPDATED: "fresh",
        toString: REDACTED_SECRET,
      },
      {
        KEEP: "real-secret",
        CASE_MISMATCH: "other",
        UPDATED: "old",
      },
    ),
    {
      KEEP: "real-secret",
      UPDATED: "fresh",
    },
  );

  assert.equal(mergeRedactedHeaders(undefined, { Authorization: "Bearer x" }), undefined);
  assert.deepEqual(mergeRedactedHeaders({}, { Authorization: "Bearer x" }), {});
  assert.deepEqual(
    mergeRedactedHeaders(
      {
        authorization: REDACTED_SECRET,
        "X-Api-Key": REDACTED_SECRET,
        "X-Unbacked-Token": REDACTED_SECRET,
        "X-Custom": "plain",
        toString: REDACTED_SECRET,
      },
      {
        Authorization: "Bearer secret-1",
        "x-api-key": "key-2",
      },
    ),
    {
      authorization: "Bearer secret-1",
      "X-Api-Key": "key-2",
      "X-Custom": "plain",
    },
  );
});

test("parseToolResultDiagnostics validates pi.tool-result payloads and ignores empty or malformed data", () => {
  const validData = {
    diagnostics: [
      { severity: "warning", message: "Output truncated", code: "output_truncated" },
      { severity: "info", message: "Using fallback shell", extra: true },
    ],
    exitCode: 0,
  };
  assert.equal(compile(ToolResultEntryDataSchema).check(validData), true);
  assert.deepEqual(parseToolResultDiagnostics(validData), validData.diagnostics);

  assert.equal(parseToolResultDiagnostics({ diagnostics: [] }), undefined);
  assert.equal(parseToolResultDiagnostics({}), undefined);
  assert.equal(parseToolResultDiagnostics(undefined), undefined);
  assert.equal(parseToolResultDiagnostics(null), undefined);
  assert.equal(parseToolResultDiagnostics("invalid"), undefined);
  assert.equal(parseToolResultDiagnostics({ diagnostics: "not-an-array" }), undefined);
  assert.equal(parseToolResultDiagnostics({ diagnostics: [{ severity: 123 }] }), undefined);
});

test("hardening schemas validate task lastOutputAt, affectedRoles, and dreamer diagnostics", () => {
  const baseTask = {
    id: "task-1",
    command: "npm test",
    status: "running" as const,
    startedAt: 100,
  };
  assert.equal(compile(BackgroundTaskRecordSchema).check({ ...baseTask, lastOutputAt: 150 }), true);
  assert.equal(
    compile(BackgroundTaskRecordSchema).check({ ...baseTask, lastOutputAt: "150" }),
    false,
  );
  assert.equal(
    compile(ProjectTaskItemSchema).check({
      ...baseTask,
      ticketId: "tk-0a1b2c3d",
      lastOutputAt: 175,
    }),
    true,
  );

  for (const role of ["router", "worker", "dreamer", "profile"]) {
    assert.equal(compile(AffectedModelRoleSchema).check(role), true);
  }
  assert.equal(compile(AffectedModelRoleSchema).check("unknown"), false);

  const affectedRole = {
    role: "worker" as const,
    target: "settings.models.worker",
    provider: "custom",
    modelId: "vendor/model",
    message: "Worker default model references removed provider custom/vendor/model",
  };
  assert.equal(compile(AffectedModelReferenceSchema).check(affectedRole), true);
  assert.equal(
    compile(AffectedModelReferenceSchema).check({ ...affectedRole, message: "" }),
    false,
  );

  const provider = {
    id: "custom",
    name: "Custom",
    authMethods: { apiKey: true, apiKeyLogin: false, oauth: false },
    configured: true,
    modelCount: 0,
    models: [],
  };
  assert.equal(
    compile(ProviderDetailResponseSchema).check({ provider, affectedRoles: [affectedRole] }),
    true,
  );
  assert.equal(compile(DeleteProviderResponseSchema).check({ ok: true }), true);
  assert.equal(
    compile(DeleteProviderResponseSchema).check({ ok: true, affectedRoles: [affectedRole] }),
    true,
  );
  assert.equal(compile(DeleteProviderResponseSchema).check({ ok: false }), false);

  for (const state of ["running", "idle", "disabled", "failing", "not_open"]) {
    assert.equal(compile(ProjectDreamerStateSchema).check(state), true);
  }
  assert.equal(compile(ProjectDreamerStateSchema).check("paused"), false);

  const dreamerDiag = {
    active: true,
    running: true,
    state: "failing" as const,
    reason: "Provider auth expired",
    modelKey: "anthropic/claude-haiku-4-5",
    inFlight: 0,
    queued: 3,
    retrying: 1,
    lastError: "401 Unauthorized",
  };
  assert.equal(compile(ProjectDreamerDiagnosticSchema).check(dreamerDiag), true);
  assert.equal(
    compile(ProjectDreamerDiagnosticSchema).check({ ...dreamerDiag, reason: "" }),
    false,
  );
  assert.equal(
    compile(ProjectDreamerDiagnosticSchema).check({ ...dreamerDiag, queued: -1 }),
    false,
  );
  assert.equal(
    compile(ProjectDiagnosticSchema).check({
      id: "demo",
      title: "Demo",
      state: "active",
      dreamerRunning: true,
      dreamer: dreamerDiag,
    }),
    true,
  );

  assert.equal(
    compile(MemoryDreamerStatusSchema).check({
      active: false,
      inFlight: 0,
      queuedLeaves: 0,
      queuedMerges: 0,
      retrying: 0,
      failing: true,
      reason: "Model unavailable",
      lastError: "HTTP 503",
    }),
    true,
  );
});

test("EeveeClient exportConfig supports includeSecrets option and AbortSignal, and deleteProvider parses affectedRoles", async () => {
  const bundle = {
    version: 1 as const,
    settings: {},
    modelProfiles: { profiles: [] },
    mcpServers: {},
  };
  const affectedRoles = [
    {
      role: "router" as const,
      target: "settings.models.router",
      provider: "custom",
      modelId: "m1",
      message: "Router model references deleted provider custom/m1",
    },
  ];
  const calls: { method: string; url: string; signal?: AbortSignal | null }[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url, signal: init?.signal });
      if (url.includes("/api/config/export")) {
        return Response.json(bundle);
      }
      if (method === "DELETE" && url.endsWith("/api/providers/custom")) {
        return Response.json({ ok: true, affectedRoles });
      }
      return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
    },
  });

  const ac1 = new AbortController();
  const ac2 = new AbortController();

  assert.deepEqual(await client.exportConfig(), bundle);
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4173/api/config/export");

  assert.deepEqual(await client.exportConfig({ includeSecrets: false }), bundle);
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4173/api/config/export");

  assert.deepEqual(await client.exportConfig({ includeSecrets: true }), bundle);
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4173/api/config/export?includeSecrets=true");

  assert.deepEqual(await client.exportConfig(ac1.signal), bundle);
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4173/api/config/export");
  assert.equal(calls.at(-1)?.signal, ac1.signal);

  assert.deepEqual(await client.exportConfig({ includeSecrets: true }, ac2.signal), bundle);
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4173/api/config/export?includeSecrets=true");
  assert.equal(calls.at(-1)?.signal, ac2.signal);

  assert.deepEqual(await client.deleteProvider("custom"), { ok: true, affectedRoles });
});

test("tool UI details schemas and parse*ToolDetails helpers validate structured tool results", () => {
  const grepPayload = {
    kind: "grep",
    matches: [
      { file: "src/index.ts", line: 12, text: "export const x = 1;" },
      { file: "src/index.ts", line: 13, text: "export const y = 2;", context: true },
    ],
    truncated: true,
    matchLimitReached: 100,
    linesTruncated: false,
    extra: "allowed",
  };
  assert.equal(compile(GrepMatchDetailSchema).check(grepPayload.matches[0]), true);
  assert.equal(compile(GrepToolDetailsSchema).check(grepPayload), true);
  assert.deepEqual(parseGrepToolDetails(grepPayload), grepPayload);
  assert.equal(
    parseGrepToolDetails({ kind: "grep", matches: [{ file: "a", line: 0, text: "" }] }),
    undefined,
  );
  assert.equal(parseGrepToolDetails({ kind: "shell", matches: [] }), undefined);
  assert.equal(parseGrepToolDetails(null), undefined);

  const shellPayload = {
    kind: "shell",
    shell: "bash",
    command: "npm test",
    cwd: "/tmp/demo",
    exitCode: 0,
    timedOut: false,
    aborted: false,
    backgrounded: true,
    taskId: "task-1",
    spillPath: "/tmp/spill.log",
    truncated: true,
    extraMeta: 42,
  };
  assert.equal(compile(ShellToolDetailsSchema).check(shellPayload), true);
  assert.deepEqual(parseShellToolDetails(shellPayload), shellPayload);
  assert.equal(
    parseShellToolDetails({ kind: "shell", shell: "powershell", command: "Get-ChildItem" })?.shell,
    "powershell",
  );
  assert.equal(parseShellToolDetails({ kind: "shell", shell: "zsh", command: "ls" }), undefined);
  assert.equal(parseShellToolDetails({ kind: "shell", shell: "bash" }), undefined);

  const askUserPayload = {
    kind: "ask_user",
    item: makeSampleInboxItem({ id: "inb-7", ticketId: "tk-0a1b2c3d" }),
    extra: true,
  };
  assert.equal(compile(AskUserToolDetailsSchema).check(askUserPayload), true);
  assert.deepEqual(parseAskUserToolDetails(askUserPayload), askUserPayload);
  assert.equal(parseAskUserToolDetails({ kind: "ask_user", item: { id: "bad" } }), undefined);
  assert.equal(parseAskUserToolDetails(undefined), undefined);

  for (const rowKind of ["user", "assistant", "tool"]) {
    assert.equal(compile(MemoryRowKindSchema).check(rowKind), true);
  }
  assert.equal(compile(MemoryRowKindSchema).check("system"), false);

  const memoryRow = {
    start: 0,
    size: 4,
    span: "0..3",
    kind: "assistant",
    at: 1_700_000_000,
    pending: false,
    text: "Summary of turns 0..3",
    custom: 1,
  };
  assert.equal(compile(MemoryRowDetailSchema).check(memoryRow), true);
  assert.equal(compile(MemoryRowDetailSchema).check({ ...memoryRow, size: 0 }), false);

  const zoomLeaf = {
    kind: "memory_zoom",
    mode: "leaf",
    span: "5",
    start: 5,
    size: 1,
    leafKind: "user",
    at: 1_700_000_123,
    text: "Please fix the bug",
    offset: 0,
    length: 18,
    total: 40,
    nextOffset: 18,
    extra: "ok",
  };
  const zoomBranch = {
    kind: "memory_zoom",
    mode: "branch",
    span: "0..3",
    start: 0,
    size: 4,
    rows: [memoryRow],
    extra: "ok",
  };
  assert.equal(compile(MemoryZoomToolDetailsSchema).check(zoomLeaf), true);
  assert.equal(compile(MemoryZoomToolDetailsSchema).check(zoomBranch), true);
  assert.deepEqual(parseMemoryZoomToolDetails(zoomLeaf), zoomLeaf);
  assert.deepEqual(parseMemoryZoomToolDetails(zoomBranch), zoomBranch);
  assert.equal(parseMemoryZoomToolDetails({ ...zoomLeaf, size: 2 }), undefined);
  assert.equal(parseMemoryZoomToolDetails({ ...zoomBranch, size: 1 }), undefined);
  assert.equal(parseMemoryZoomToolDetails({ kind: "memory_zoom", mode: "root" }), undefined);
  assert.equal(parseMemoryZoomToolDetails({ ...zoomLeaf, nextOffset: 0 }), undefined);
  const turnCall = {
    call: 1,
    tool: "bash",
    arguments: '{"command":"npm test"}',
    status: "failed",
    exitCode: 1,
    outputChars: 4_096,
    diagnosticsChars: 40,
  };
  const zoomTurn = {
    ...zoomLeaf,
    leafKind: "assistant",
    text: "Running the tests.",
    calls: [turnCall, { call: 2, tool: "read", arguments: "{}", outputChars: 0 }],
  };
  assert.deepEqual(parseMemoryZoomToolDetails(zoomTurn), zoomTurn);
  const zoomCall = { ...zoomLeaf, leafKind: "assistant", call: 1, field: "diagnostics" };
  assert.deepEqual(parseMemoryZoomToolDetails(zoomCall), zoomCall);
  assert.equal(parseMemoryZoomToolDetails({ ...zoomCall, field: "prose" }), undefined);
  assert.equal(parseMemoryZoomToolDetails({ ...zoomCall, call: 0 }), undefined);
  assert.equal(
    parseMemoryZoomToolDetails({ ...zoomTurn, calls: [{ ...turnCall, status: "running" }] }),
    undefined,
  );

  const searchHit = {
    start: 7,
    size: 1,
    span: "7+1",
    kind: "assistant",
    at: 1_700_000_000,
    text: "…oauth token expired…",
    matches: [
      { term: "oauth", offset: 30, length: 5 },
      {
        term: "oauth",
        entry: 42,
        field: "output",
        fieldOffset: 3,
        tool: "bash",
        call: 2,
        offset: 80,
        length: 5,
      },
    ],
  };
  const searchPayload = {
    kind: "memory_search",
    query: "oauth",
    order: "relevance",
    hits: [searchHit],
    more: true,
    snapshot: 20,
    nextOffset: 10,
    extra: true,
  };
  assert.equal(compile(MemorySearchToolDetailsSchema).check(searchPayload), true);
  assert.deepEqual(parseMemorySearchToolDetails(searchPayload), searchPayload);
  const recentPayload = { kind: "memory_search", query: "oauth", order: "recent", hits: [] };
  assert.deepEqual(parseMemorySearchToolDetails({ ...recentPayload, nextBefore: 12 }), {
    ...recentPayload,
    nextBefore: 12,
  });
  assert.equal(parseMemorySearchToolDetails({ ...recentPayload, nextBefore: 0 }), undefined);
  assert.equal(parseMemorySearchToolDetails({ ...searchPayload, order: "newest" }), undefined);
  assert.equal(
    parseMemorySearchToolDetails({ ...searchPayload, hits: [{ ...searchHit, size: 4 }] }),
    undefined,
  );
  assert.equal(
    parseMemorySearchToolDetails({
      ...searchPayload,
      hits: [{ ...searchHit, matches: [{ term: "oauth", field: "prose", offset: 0, length: 5 }] }],
    }),
    undefined,
  );
  assert.equal(parseMemorySearchToolDetails({ kind: "memory_search", hits: [] }), undefined);
});

test("ConfigBundleSchema validates modelsConfig against ModelsConfigInputSchema", () => {
  const baseBundle = {
    version: 1 as const,
    settings: {},
    modelProfiles: { profiles: [] },
    mcpServers: {},
  };
  const checkBundle = compile(ConfigBundleSchema);

  assert.equal(checkBundle.check(baseBundle), true);
  assert.equal(
    checkBundle.check({
      ...baseBundle,
      modelsConfig: {
        providers: {
          local: {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            models: [{ id: "local-model", contextWindow: 200_000 }],
          },
        },
      },
    }),
    true,
  );
  assert.equal(
    checkBundle.check({
      ...baseBundle,
      modelsConfig: { providers: "not-a-map" },
    }),
    false,
  );
  assert.equal(
    checkBundle.check({
      ...baseBundle,
      modelsConfig: {
        providers: {
          bad: { oauth: "unsupported" },
        },
      },
    }),
    false,
  );
  assert.equal(
    checkBundle.check({
      ...baseBundle,
      modelsConfig: {
        providers: {
          bad: { models: [{ id: "" }] },
        },
      },
    }),
    false,
  );
});

test("deepEqualJson and validateProviderBaseUrlCode enforce canonical contracts", () => {
  assert.equal(deepEqualJson(1, 1), true);
  assert.equal(deepEqualJson(Number.NaN, Number.NaN), true);
  assert.equal(deepEqualJson(+0, -0), false);
  assert.equal(deepEqualJson(null, null), true);
  assert.equal(deepEqualJson(null, {}), false);
  assert.equal(deepEqualJson([1, { a: "x", b: undefined }], [1, { a: "x" }]), true);
  assert.equal(deepEqualJson({ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 }), true);
  assert.equal(deepEqualJson({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(deepEqualJson([1, 2], { 0: 1, 1: 2 }), false);

  assert.equal(validateProviderBaseUrlCode("https://api.example.com/v1"), undefined);
  assert.equal(validateProviderBaseUrlCode("http://127.0.0.1:8080"), undefined);
  assert.equal(validateProviderBaseUrlCode(""), "required");
  assert.equal(validateProviderBaseUrlCode("   "), "required");
  assert.equal(validateProviderBaseUrlCode(" https://api.example.com"), "whitespace");
  assert.equal(validateProviderBaseUrlCode("not a url"), "absolute");
  assert.equal(validateProviderBaseUrlCode("ftp://api.example.com"), "protocol");
  assert.equal(validateProviderBaseUrlCode("https://user:pass@api.example.com"), "credentials");
  assert.equal(validateProviderBaseUrlCode("https://api.example.com?foo=1"), "query_or_fragment");
  assert.equal(validateProviderBaseUrlCode("https://api.example.com#hash"), "query_or_fragment");

  for (const [sample, expectedCode] of [
    ["", "required"],
    [" https://x.test", "whitespace"],
    ["relative/path", "absolute"],
    ["file:///tmp/x", "protocol"],
    ["https://u@x.test", "credentials"],
    ["https://x.test?a=1", "query_or_fragment"],
  ] as const) {
    assert.equal(validateProviderBaseUrlCode(sample), expectedCode);
    assert.equal(validateProviderBaseUrl(sample), PROVIDER_BASE_URL_ERRORS[expectedCode]);
  }
});

test("MCP and skills PATCH schemas enforce REST request contracts", () => {
  const checkRolesPatch = compile(McpServerRolesPatchSchema);
  assert.equal(checkRolesPatch.check({ router: true, worker: null }), true);
  assert.equal(checkRolesPatch.check({ router: "yes" }), false);

  const checkPatchServer = compile(PatchMcpServerRequestSchema);
  assert.equal(checkPatchServer.check({}), true);
  assert.equal(
    checkPatchServer.check({
      type: "stdio",
      command: "npx",
      args: ["-y", "mcp-demo"],
      env: { TOKEN: "abc", OLD_KEY: null },
      cwd: null,
      enabled: true,
      description: "Demo server",
      timeout: 30_000,
      exposure: "direct",
      toolExposure: { search: "direct", noisy: null },
      roles: { router: true, worker: false },
    }),
    true,
  );
  assert.equal(
    checkPatchServer.check({
      type: "streamable-http",
      url: "https://mcp.example.com",
      headers: { Authorization: "Bearer x", "X-Old": null },
      description: null,
      timeout: null,
      exposure: null,
      toolExposure: null,
      roles: null,
    }),
    true,
  );
  assert.equal(checkPatchServer.check({ enabled: null }), false);
  assert.equal(checkPatchServer.check({ timeout: 0 }), false);
  assert.equal(checkPatchServer.check({ command: "" }), false);
  assert.equal(checkPatchServer.check({ url: "" }), false);
  assert.equal(checkPatchServer.check({ type: "sse" }), false);

  const checkPatchSkills = compile(PatchSkillsPolicyRequestSchema);
  assert.equal(
    checkPatchSkills.check({ entries: { commit: "user", review: "disabled", old: null } }),
    true,
  );
  assert.equal(checkPatchSkills.check({ entries: {} }), true);
  assert.equal(checkPatchSkills.check({ entries: { commit: "invalid" } }), false);
  assert.equal(checkPatchSkills.check({}), false);
});
