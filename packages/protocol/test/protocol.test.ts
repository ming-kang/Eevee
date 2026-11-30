import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "@earendil-works/pi-schema";
import {
  type AllBoardsStreamEvent,
  type BoardStreamEvent,
  type ConversationStreamEvent,
  EeveeApiError,
  EeveeClient,
  type LoginStreamEvent,
  type ScopedMcpClient,
  type ScopedSkillsClient,
  type TaskStreamEvent,
} from "../src/client.ts";
import {
  AgentDocPayloadSchema,
  AllBoardsRemovedEventSchema,
  AllBoardsSnapshotEventSchema,
  AllBoardsUpdateEventSchema,
  AnswerQuestionRequestSchema,
  AnswerQuestionResponseSchema,
  AuthTypeSchema,
  BackgroundTaskStatusSchema,
  BoardViewSchema,
  BuiltinModelMatchRequestSchema,
  BuiltinModelMatchResponseSchema,
  buildTaskLineMatcher,
  CompatFieldInfoSchema,
  ConfigBundleSchema,
  ContentBlockSchema,
  ConversationFailedEventSchema,
  ConversationPatchEventSchema,
  ConversationRefSchema,
  ConversationSnapshotEventSchema,
  ConversationViewPayloadSchema,
  CreateProjectRequestSchema,
  CreateProjectResponseSchema,
  CreateTicketRequestSchema,
  DEFAULT_MCP_EXPOSURE,
  DEFAULT_MODEL_PROFILE_PRESETS,
  DeleteProjectResponseSchema,
  DeleteTicketResponseSchema,
  DeltaOpSchema,
  describeProviderConnectionNote,
  describeProviderConnectionUrl,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  EntriesQuerySchema,
  effectiveContextTokens,
  estimateTokens,
  GetProjectResponseSchema,
  HealthResponseSchema,
  ImportProviderModelsRequestSchema,
  ImportProviderModelsResponseSchema,
  InboxDocPayloadSchema,
  isActiveTaskStatus,
  isMcpHttpConfig,
  isMcpOverrideEntry,
  isMcpStdioConfig,
  isTerminalTaskStatus,
  KillWorkerTaskResponseSchema,
  ListDirectoriesQuerySchema,
  ListDirectoriesResponseSchema,
  ListEntriesResponseSchema,
  ListModelsResponseSchema,
  ListProjectsResponseSchema,
  ListProjectTasksResponseSchema,
  ListProvidersResponseSchema,
  ListWorkerTasksQuerySchema,
  ListWorkerTasksResponseSchema,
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
  McpOAuthConfigSchema,
  McpOAuthEventSchema,
  McpOAuthInputRequestSchema,
  McpServerConfigSchema,
  McpServerEntryInputSchema,
  McpServerOverrideSchema,
  McpServerRolesInputSchema,
  McpServerRolesSchema,
  McpServerSnapshotSchema,
  McpServerStatusSchema,
  McpServerToolSummarySchema,
  type McpStateResponse,
  McpStateResponseSchema,
  McpStdioServerConfigSchema,
  ModelChoiceSchema,
  ModelDetailSchema,
  ModelEntryConfigSchema,
  ModelInfoSchema,
  ModelOverrideConfigSchema,
  ModelProfileSchema,
  ModelProfilesDocumentSchema,
  ModelSlotsOverrideSchema,
  ModelsConfigDiagnosticSchema,
  ModelsConfigInputSchema,
  ModelsQuerySchema,
  mcpConnectionFieldsMatch,
  modelCatalogUrl,
  NoticeDataSchema,
  normalizeMcpExposure,
  OkResponseSchema,
  OutputSliceSchema,
  PartialModelCostSchema,
  PROTOCOL_VERSION,
  ProbeProviderRequestSchema,
  ProbeProviderResponseSchema,
  ProblemSchema,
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
  parseInboxDocPayload,
  parseLiveDocPayload,
  parseMcpExposure,
  parseNoticeData,
  parseOptionalWithSchema,
  parseSseStream,
  parseTaskNotificationData,
  parseWithSchema,
  providerBaseUrlPlaceholder,
  QuestionIdSchema,
  QuestionRecordSchema,
  ReadWorkerTaskQuerySchema,
  ReadWorkerTaskResponseSchema,
  ReconnectMcpRequestSchema,
  ReconnectMcpResponseSchema,
  RefreshModelsRequestSchema,
  RefreshModelsResponseSchema,
  ReloadModelsResponseSchema,
  ROUTER_TOGGLEABLE_TOOLS,
  ScanOrderSchema,
  SchemaValidationError,
  SendMessageRequestSchema,
  SendMessageResponseSchema,
  SetApiKeyRequestSchema,
  SkillDiagnosticSchema,
  SkillEntrySchema,
  SkillPolicyMapSchema,
  SkillsListResponseSchema,
  SkillTriggerModeSchema,
  SmokeTestModelRequestSchema,
  SmokeTestModelResponseSchema,
  StartLoginRequestSchema,
  StartLoginResponseSchema,
  StartMcpOAuthResponseSchema,
  StreamEndEventSchema,
  StreamWorkerTaskQuerySchema,
  SubmissionStatusSchema,
  TASK_FILTER_MAX_CONTEXT_LINES,
  TaskCancelReasonSchema,
  TaskListStatusFilterSchema,
  TaskNotificationDataSchema,
  TaskOutputSliceSchema,
  TaskReadModeSchema,
  TaskShellSchema,
  TaskStreamChunkEventSchema,
  TaskStreamSnapshotEventSchema,
  TaskStreamStatusEventSchema,
  THINKING_LEVELS,
  ThinkingLevelConfigSchema,
  ThinkingLevelSchema,
  TicketIdSchema,
  TicketRecordSchema,
  TicketResponseSchema,
  TicketStatusSchema,
  TicketTodoItemSchema,
  TicketTodoStatusSchema,
  TicketUpdatedNoticeDataSchema,
  ToolsSettingsSchema,
  UpdateProjectRequestSchema,
  UpdateTicketRequestSchema,
  UpsertGlobalMcpServerRequestSchema,
  UpsertMcpServerRequestSchema,
  UpsertProviderModelRequestSchema,
  UpsertProviderRequestSchema,
  UsageMetricsSchema,
  UsageStateSchema,
  validateProviderBaseUrl,
  validateTaskReadOptions,
  WhenBusySchema,
  WindowQuerySchema,
  WORKER_DEFAULT_DISABLED_TOOLS,
  WORKER_TOGGLEABLE_TOOLS,
  WorkerBoardItemSchema,
  WorkerIdSchema,
  WorkerStatusSchema,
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

test("protocol schemas validate canonical IDs and health payloads", () => {
  const checkWorker = compile(WorkerIdSchema);
  const checkTicket = compile(TicketIdSchema);
  const checkHealth = compile(HealthResponseSchema);

  assert.equal(checkWorker.check("worker-a1b2c3"), true);
  assert.equal(checkWorker.check("w1"), false);
  assert.equal(checkWorker.check("worker-short"), false);
  assert.equal(checkTicket.check("ticket-8k2m9p"), true);
  assert.equal(checkTicket.check("t12"), false);
  assert.equal(checkTicket.check("x1"), false);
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

test("protocol schemas validate IDs, enums, project, message, board, and stream payloads", () => {
  assert.equal(compile(ProjectIdSchema).check("demo-1.a_b"), true);
  assert.equal(compile(ProjectIdSchema).check("-bad"), false);
  assert.equal(compile(ProjectIdSchema).check("a".repeat(65)), false);
  assert.equal(compile(QuestionIdSchema).check("q1"), true);
  assert.equal(compile(QuestionIdSchema).check("q0"), false);

  const checkRef = compile(ConversationRefSchema);
  assert.equal(checkRef.check("router"), true);
  assert.equal(checkRef.check("worker-a1b2c3"), true);
  assert.equal(checkRef.check("w0"), false);
  assert.equal(checkRef.check("other"), false);

  assert.equal(compile(WorkerStatusSchema).check("queued"), true);
  assert.equal(compile(WorkerStatusSchema).check("paused"), false);
  assert.equal(compile(TicketStatusSchema).check("draft"), true);
  assert.equal(compile(TicketStatusSchema).check("open"), true);
  assert.equal(compile(TicketStatusSchema).check("done"), true);
  assert.equal(compile(TicketStatusSchema).check("cancelled"), true);
  assert.equal(compile(TicketTodoStatusSchema).check("pending"), true);
  assert.equal(compile(TicketTodoStatusSchema).check("in_progress"), true);
  assert.equal(compile(TicketTodoStatusSchema).check("completed"), true);
  assert.equal(
    compile(TicketTodoItemSchema).check({ content: "Write tests", status: "in_progress" }),
    true,
  );
  assert.equal(compile(TicketTodoItemSchema).check({ content: "", status: "pending" }), false);
  const checkTaskStatus = compile(BackgroundTaskStatusSchema);
  for (const status of [
    "queued",
    "running",
    "stopping",
    "completed",
    "failed",
    "timed_out",
    "cancelled",
    "interrupted",
  ]) {
    assert.equal(checkTaskStatus.check(status), true);
  }
  assert.equal(checkTaskStatus.check("exited"), false);
  assert.equal(checkTaskStatus.check("killed"), false);
  assert.equal(compile(TaskShellSchema).check("bash"), true);
  assert.equal(compile(TaskShellSchema).check("powershell"), true);
  assert.equal(compile(TaskShellSchema).check("zsh"), false);
  assert.equal(compile(TaskCancelReasonSchema).check("user"), true);
  assert.equal(compile(TaskCancelReasonSchema).check("tool"), true);
  assert.equal(compile(TaskCancelReasonSchema).check("abort"), true);
  assert.equal(compile(TaskListStatusFilterSchema).check("all"), true);
  assert.equal(compile(TaskListStatusFilterSchema).check("active"), true);
  assert.equal(compile(TaskListStatusFilterSchema).check("finished"), true);
  assert.equal(compile(TaskListStatusFilterSchema).check("unknown"), false);
  assert.equal(compile(ThinkingLevelSchema).check("xhigh"), true);
  assert.equal(compile(WhenBusySchema).check("steer"), true);
  assert.equal(compile(SubmissionStatusSchema).check("unanswered"), true);

  assert.equal(compile(ProblemSchema).check({ code: "bad", message: "Nope" }), true);
  assert.equal(compile(ProblemSchema).check({ code: "", message: "Nope" }), false);

  const model = { provider: "openai", modelId: "gpt-4o", thinkingLevel: "medium" as const };
  assert.equal(compile(ModelChoiceSchema).check(model), true);
  assert.equal(
    compile(ModelSlotsOverrideSchema).check({ router: model, worker: model, dreamer: model }),
    true,
  );

  const project = {
    id: "demo",
    title: "Demo",
    workspaces: ["/tmp/demo"],
    memory: "Keep tests fast",
    createdAt: 1,
    updatedAt: 2,
  };
  assert.equal(compile(ProjectSummarySchema).check(project), true);
  assert.equal(compile(CreateProjectRequestSchema).check({ workspaces: ["/tmp/demo"] }), true);
  assert.equal(compile(CreateProjectRequestSchema).check({ workspaces: [] }), false);
  assert.equal(compile(CreateProjectResponseSchema).check({ project }), true);
  assert.equal(compile(ListProjectsResponseSchema).check({ projects: [project] }), true);
  assert.equal(compile(GetProjectResponseSchema).check({ project }), true);

  assert.equal(
    compile(SendMessageRequestSchema).check({ text: "hello", whenBusy: "reject" }),
    true,
  );
  assert.equal(compile(SendMessageRequestSchema).check({ text: "" }), false);
  assert.equal(
    compile(SendMessageResponseSchema).check({ submissionId: 1, status: "placed" }),
    true,
  );

  const board = {
    workers: [
      {
        id: "worker-a1b2c3",
        ticketId: "ticket-8k2m9p",
        name: "builder",
        cwd: "/tmp/demo",
        conversationId: 2,
        profile: "Balanced",
        model,
        createdAt: 10,
        status: "running",
        activeTaskCount: 1,
        tasks: [
          {
            id: "task-1",
            durableTaskId: 4,
            shell: "bash",
            command: "npm test",
            cwd: "/tmp/demo",
            status: "running",
            logPath: "/tmp/log.txt",
            logTruncated: false,
            startedAt: 11,
          },
        ],
      },
    ],
    tickets: [
      {
        id: "ticket-8k2m9p",
        workerId: "worker-a1b2c3",
        title: "Build it",
        body: "## Goal\nBuild the module.",
        todos: [{ content: "Implement core", status: "completed" as const }],
        status: "open",
        createdAt: 10,
        updatedAt: 11,
      },
      {
        id: "ticket-d4e5f6",
        title: "Draft idea",
        body: "",
        todos: [],
        status: "draft",
        createdAt: 12,
        updatedAt: 12,
      },
    ],
    questions: [
      {
        id: "q1",
        items: [{ question: "Which target?", options: ["a", "b"], recommended: "a" }],
        askedAt: 12,
      },
    ],
  };
  assert.equal(compile(WorkerBoardItemSchema).check(board.workers[0]), true);
  assert.equal(compile(TicketRecordSchema).check(board.tickets[0]), true);
  assert.equal(compile(TicketRecordSchema).check(board.tickets[1]), true);
  assert.equal(compile(QuestionRecordSchema).check(board.questions[0]), true);
  assert.equal(compile(BoardViewSchema).check(board), true);
  assert.equal(
    compile(BoardViewSchema).check({ ...board, workers: [{ ...board.workers[0], extra: 1 }] }),
    false,
  );
  assert.equal(
    compile(CreateTicketRequestSchema).check({
      title: "Draft spec",
      body: "# Spec",
      todos: [{ content: "Step 1", status: "pending" }],
    }),
    true,
  );
  assert.equal(compile(CreateTicketRequestSchema).check({ title: "" }), false);
  assert.equal(
    compile(UpdateTicketRequestSchema).check({
      title: "Refined spec",
      body: "Updated body",
      status: "done",
      note: null,
    }),
    true,
  );
  assert.equal(compile(TicketResponseSchema).check({ ticket: board.tickets[0] }), true);
  assert.equal(compile(DeleteTicketResponseSchema).check({ ok: true, id: "ticket-d4e5f6" }), true);
  assert.equal(DEFAULT_MODEL_PROFILE_PRESETS.length, 3);

  const view = {
    conversation: { id: 1 },
    entries: [
      { id: 1, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
    ],
    docs: { "pi.live": {} },
  };
  assert.equal(compile(ConversationViewPayloadSchema).check(view), true);
  assert.equal(compile(ConversationSnapshotEventSchema).check({ view }), true);
  assert.equal(compile(ConversationPatchEventSchema).check({ ops: [], retired: false }), true);
  assert.equal(compile(ConversationFailedEventSchema).check({ message: "boom" }), true);
  assert.equal(compile(StreamEndEventSchema).check({ reason: "ended" }), true);
  assert.equal(compile(StreamEndEventSchema).check({ reason: "terminal" }), true);
  assert.equal(compile(StreamEndEventSchema).check({ reason: "completed" }), true);

  assert.deepEqual(parseWithSchema(ProblemSchema, { code: "x", message: "y" }), {
    code: "x",
    message: "y",
  });
  assert.throws(
    () => parseWithSchema(SendMessageRequestSchema, { text: "" }, "send request"),
    SchemaValidationError,
  );
});

test("tool settings schemas validate policies, project overrides, and canonical tool metadata", () => {
  const tools = {
    router: { read: true, ls: false },
    worker: { bash: false, powershell: true, grep: true },
    codemode: { mode: "only", inlineBudget: 0 },
  };
  assert.equal(compile(ToolsSettingsSchema).check(tools), true);
  assert.equal(compile(ToolsSettingsSchema).check({}), true);
  assert.equal(compile(ToolsSettingsSchema).check({ codemode: { mode: "automatic" } }), false);
  assert.equal(compile(ToolsSettingsSchema).check({ codemode: { inlineBudget: -1 } }), false);
  assert.equal(compile(ToolsSettingsSchema).check({ codemode: { inlineBudget: 1.5 } }), false);
  assert.equal(compile(ToolsSettingsSchema).check({ worker: { bash: "yes" } }), false);

  assert.equal(compile(EngineSettingsSchema).check({ tools }), true);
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

  assert.deepEqual(ROUTER_TOGGLEABLE_TOOLS, ["read", "ls", "find", "grep", "tool_search"]);
  assert.deepEqual(WORKER_TOGGLEABLE_TOOLS, [
    "read",
    "write",
    "edit",
    "bash",
    "powershell",
    "tasks",
    "ls",
    "find",
    "grep",
    "tool_search",
  ]);
  assert.deepEqual(WORKER_DEFAULT_DISABLED_TOOLS, ["powershell", "ls", "find", "grep"]);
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

test("EeveeClient sends bearer auth, maps Problem errors, validates payloads, and applies delta patches", async () => {
  const requests: { url: string; method: string; auth?: string; body?: string }[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173/",
    token: "secret-token",
    fetch: async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization") ?? undefined,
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
      if (url.endsWith("/projects/missing")) {
        return Response.json(
          { code: "project_not_found", message: "Unknown project", detail: "missing" },
          { status: 404 },
        );
      }
      if (url.endsWith("/projects/invalid-payload")) {
        return Response.json({ project: { id: "bad!" } }, { status: 200 });
      }
      if (url.endsWith("/projects/demo/board/stream")) {
        return sseResponse([
          `event: board\ndata: ${JSON.stringify({ workers: [], tickets: [], questions: [] })}\n\n`,
          `event: end\ndata: ${JSON.stringify({ reason: "closed" })}\n\n`,
        ]);
      }
      if (url.includes("/projects/demo/conversations/router/stream")) {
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
      if (url.includes("/projects/unsafe/conversations/router/stream")) {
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
  assert.equal(requests[0]?.auth, "Bearer secret-token");

  await assert.rejects(
    client.getProject("missing"),
    (error: unknown) =>
      error instanceof EeveeApiError &&
      error.status === 404 &&
      error.problem.code === "project_not_found",
  );

  await assert.rejects(client.getProject("invalid-payload"), SchemaValidationError);

  const boardEvents: BoardStreamEvent[] = [];
  for await (const event of client.streamBoard("demo")) {
    boardEvents.push(event);
  }
  assert.deepEqual(boardEvents, [
    { type: "board", board: { workers: [], tickets: [], questions: [] } },
    { type: "end", reason: "closed" },
  ]);

  const convEvents: ConversationStreamEvent[] = [];
  for await (const event of client.streamConversation("demo", "router", {
    from: 1,
    min: 10,
    max: 20,
  })) {
    convEvents.push(event);
  }
  assert.equal(convEvents.length, 6);
  assert.equal(convEvents[0]?.type, "snapshot");
  assert.equal(convEvents[2]?.type, "patch");
  if (convEvents[2]?.type === "patch") {
    const live = convEvents[2].view.docs["pi.live"] as {
      generation?: { message?: { content?: Array<{ text?: string }> } };
    };
    assert.equal(live.generation?.message?.content?.[0]?.text, "Hello");
  }
  if (convEvents[0]?.type === "snapshot") {
    assert.deepEqual(convEvents[0].view.docs["pi.live"], {});
    assert.equal(convEvents[0].view.entries.length, 1);
  }
  assert.equal(convEvents[3]?.type, "patch");
  if (convEvents[3]?.type === "patch") {
    assert.equal(convEvents[3].view.entries.length, 2);
    assert.equal(
      (convEvents[3].view.docs["pi.live"] as { generation?: unknown }).generation,
      undefined,
    );
  }
  assert.deepEqual(convEvents[4], { type: "failed", message: "temporary" });
  assert.deepEqual(convEvents[5], { type: "end", reason: "ended" });

  await assert.rejects(async () => {
    for await (const _ of client.streamConversation("unsafe", "router")) {
    }
  }, /unsafe path segment|__proto__/);
});

test("protocol 4B schemas and EeveeClient methods validate entries, intervention, answer, tasks, and eventId resume", async () => {
  assert.equal(compile(ScanOrderSchema).check("ascending"), true);
  assert.equal(compile(ScanOrderSchema).check("descending"), true);
  assert.equal(compile(ScanOrderSchema).check("random"), false);

  assert.equal(compile(OkResponseSchema).check({ ok: true }), true);
  assert.equal(compile(OkResponseSchema).check({ ok: false }), false);

  assert.equal(compile(AnswerQuestionRequestSchema).check({ answers: ["yes"] }), true);
  assert.equal(compile(AnswerQuestionRequestSchema).check({ answers: [] }), false);

  const answeredQuestion = {
    id: "q1",
    items: [{ question: "Proceed?" }],
    answers: ["yes"],
    askedAt: 100,
    answeredAt: 200,
  };
  assert.equal(compile(AnswerQuestionResponseSchema).check({ question: answeredQuestion }), true);

  assert.equal(compile(TaskReadModeSchema).check("head"), true);
  assert.equal(compile(TaskReadModeSchema).check("tail"), true);
  assert.equal(compile(TaskReadModeSchema).check("middle"), false);

  const outputSlice = {
    text: "line1\n",
    totalBytes: 6,
    truncated: false,
    fromByte: 0,
    endByte: 6,
    matchedLines: 1,
    totalMatchedLines: 1,
    scanTruncated: false,
  };
  assert.equal(compile(TaskOutputSliceSchema).check(outputSlice), true);
  assert.equal(compile(OutputSliceSchema).check(outputSlice), true);
  assert.equal(compile(TaskOutputSliceSchema).check({ ...outputSlice, totalBytes: -1 }), false);
  assert.equal(compile(TaskOutputSliceSchema).check({ ...outputSlice, matchedLines: -1 }), false);

  const taskRecord = {
    id: "task-1",
    durableTaskId: 4,
    shell: "bash" as const,
    command: "node -e 'console.log(1)'",
    status: "running" as const,
    startedAt: 100,
  };
  const cancelledRecord = {
    ...taskRecord,
    status: "cancelled" as const,
    cancelReason: "user" as const,
    logTruncated: true,
    logError: "disk full",
    endedAt: 300,
  };
  assert.equal(
    compile(ListWorkerTasksResponseSchema).check({ tasks: [taskRecord, cancelledRecord] }),
    true,
  );
  assert.equal(
    compile(ReadWorkerTaskResponseSchema).check({ task: taskRecord, output: outputSlice }),
    true,
  );
  assert.equal(compile(KillWorkerTaskResponseSchema).check({ task: cancelledRecord }), true);
  assert.equal(
    compile(TaskStreamSnapshotEventSchema).check({ task: taskRecord, output: outputSlice }),
    true,
  );
  assert.equal(
    compile(TaskStreamChunkEventSchema).check({
      text: "more\n",
      fromByte: 6,
      endByte: 11,
      totalBytes: 11,
    }),
    true,
  );
  assert.equal(compile(TaskStreamStatusEventSchema).check({ task: cancelledRecord }), true);

  const entriesPage = {
    entries: [
      { id: 2, conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
    ],
    nextCursor: "eyJhZnRlciI6Mn0",
  };
  assert.equal(compile(ListEntriesResponseSchema).check(entriesPage), true);
  assert.equal(compile(ListEntriesResponseSchema).check({ entries: [], nextCursor: "" }), false);

  const calls: { url: string; method: string; headers: Headers; body?: string }[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    token: "tok-4b",
    fetch: async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        headers,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (url.includes("/conversations/w1/entries")) {
        return Response.json(entriesPage);
      }
      if (url.includes("/conversations/router/entries")) {
        return Response.json({ entries: "invalid" });
      }
      if (url.endsWith("/conversations/w1/interrupt")) {
        return Response.json({ ok: true });
      }
      if (url.endsWith("/conversations/w1/retry")) {
        return Response.json({ submissionId: 9, status: "placed" }, { status: 202 });
      }
      if (url.endsWith("/questions/q1/answer")) {
        return Response.json({ question: answeredQuestion });
      }
      if (url.includes("/workers/w1/tasks/task-1/kill")) {
        return Response.json({ task: cancelledRecord });
      }
      if (url.includes("/workers/w1/tasks/task-1/stream")) {
        const completedRecord = {
          ...taskRecord,
          status: "completed" as const,
          exitCode: 0,
          endedAt: 250,
        };
        return sseResponse([
          `event: snapshot\ndata: ${JSON.stringify({ task: taskRecord, output: outputSlice })}\n\n`,
          `event: chunk\ndata: ${JSON.stringify({ text: "more\n", fromByte: 6, endByte: 11, totalBytes: 11 })}\n\n`,
          `event: status\ndata: ${JSON.stringify({ task: completedRecord })}\n\n`,
          `event: end\ndata: ${JSON.stringify({ reason: "completed" })}\n\n`,
        ]);
      }
      if (url.includes("/workers/w1/tasks/task-2/stream")) {
        const terminalRecord = {
          ...taskRecord,
          id: "task-2",
          status: "completed" as const,
          exitCode: 0,
          endedAt: 200,
        };
        return sseResponse([
          `event: snapshot\ndata: ${JSON.stringify({ task: terminalRecord, output: outputSlice })}\n\n`,
          `event: end\ndata: ${JSON.stringify({ reason: "terminal" })}\n\n`,
        ]);
      }
      if (url.includes("/workers/w1/tasks/task-1")) {
        return Response.json({ task: taskRecord, output: outputSlice });
      }
      if (url.includes("/workers/w1/tasks")) {
        return Response.json({ tasks: [taskRecord] });
      }
      if (url.includes("/conversations/router/stream")) {
        const snapshot = {
          view: {
            conversation: { id: 1 },
            entries: [
              {
                id: 5,
                conversationId: 1,
                kind: "pi.user",
                model: [{ role: "user", content: "q" }],
              },
            ],
            docs: { "pi.live": {} },
          },
        };
        const patch = {
          ops: [["p", ["entries"], 1, 0, [{ id: 6, conversationId: 1, kind: "pi.assistant" }]]],
          retired: false,
        };
        return sseResponse([
          `id: 5\nevent: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`,
          `id: 6\nevent: patch\ndata: ${JSON.stringify(patch)}\n\n`,
          `event: end\ndata: ${JSON.stringify({ reason: "ended" })}\n\n`,
        ]);
      }
      return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
    },
  });

  const listed = await client.listEntries("demo", "w1", {
    order: "ascending",
    limit: 20,
    minEntryId: 1,
    maxEntryId: 50,
    cursor: "abc",
  });
  assert.deepEqual(listed, entriesPage);
  const listUrl = new URL(calls[0]?.url ?? "");
  assert.equal(listUrl.pathname, "/api/projects/demo/conversations/w1/entries");
  assert.equal(listUrl.searchParams.get("order"), "ascending");
  assert.equal(listUrl.searchParams.get("limit"), "20");
  assert.equal(listUrl.searchParams.get("minEntryId"), "1");
  assert.equal(listUrl.searchParams.get("maxEntryId"), "50");
  assert.equal(listUrl.searchParams.get("cursor"), "abc");

  await assert.rejects(client.listEntries("demo", "router"), SchemaValidationError);

  assert.deepEqual(await client.interrupt("demo", "w1"), { ok: true });
  assert.equal(calls.at(-1)?.method, "POST");
  assert.equal(calls.at(-1)?.body, undefined);

  assert.deepEqual(await client.retry("demo", "w1"), { submissionId: 9, status: "placed" });
  assert.equal(calls.at(-1)?.method, "POST");

  const answered = await client.answerQuestion("demo", "q1", { answers: ["yes"] });
  assert.equal(answered.question.id, "q1");
  assert.equal(calls.at(-1)?.body, JSON.stringify({ answers: ["yes"] }));

  const taskList = await client.listWorkerTasks("demo", "w1", { status: "active", limit: 10 });
  assert.equal(taskList.tasks.length, 1);
  const taskListUrl = new URL(calls.at(-1)?.url ?? "");
  assert.equal(taskListUrl.pathname, "/api/projects/demo/workers/w1/tasks");
  assert.equal(taskListUrl.searchParams.get("status"), "active");
  assert.equal(taskListUrl.searchParams.get("limit"), "10");

  const taskRead = await client.readWorkerTask("demo", "w1", "task-1", {
    mode: "head",
    bytes: 512,
    sinceBytes: 0,
    endByte: 1024,
    filter: "/line/i",
    contextLines: 2,
  });
  assert.equal(taskRead.output.text, "line1\n");
  const taskReadUrl = new URL(calls.at(-1)?.url ?? "");
  assert.equal(taskReadUrl.searchParams.get("mode"), "head");
  assert.equal(taskReadUrl.searchParams.get("bytes"), "512");
  assert.equal(taskReadUrl.searchParams.get("sinceBytes"), "0");
  assert.equal(taskReadUrl.searchParams.get("endByte"), "1024");
  assert.equal(taskReadUrl.searchParams.get("filter"), "/line/i");
  assert.equal(taskReadUrl.searchParams.get("contextLines"), "2");

  const killed = await client.killWorkerTask("demo", "w1", "task-1");
  assert.equal(killed.task.status, "cancelled");
  assert.equal(killed.task.cancelReason, "user");

  const taskStreamEvents: TaskStreamEvent[] = [];
  for await (const event of client.streamWorkerTask("demo", "w1", "task-1", {
    mode: "tail",
    bytes: 2048,
    sinceBytes: 0,
  })) {
    taskStreamEvents.push(event);
  }
  const taskStreamUrl = new URL(calls.at(-1)?.url ?? "");
  assert.equal(taskStreamUrl.pathname, "/api/projects/demo/workers/w1/tasks/task-1/stream");
  assert.equal(taskStreamUrl.searchParams.get("mode"), "tail");
  assert.equal(taskStreamUrl.searchParams.get("bytes"), "2048");
  assert.equal(taskStreamUrl.searchParams.get("sinceBytes"), "0");
  assert.deepEqual(
    taskStreamEvents.map((e) => e.type),
    ["snapshot", "chunk", "status", "end"],
  );
  if (taskStreamEvents[1]?.type === "chunk") {
    assert.equal(taskStreamEvents[1].text, "more\n");
    assert.equal(taskStreamEvents[1].fromByte, 6);
    assert.equal(taskStreamEvents[1].endByte, 11);
    assert.equal(taskStreamEvents[1].totalBytes, 11);
  }
  if (taskStreamEvents[3]?.type === "end") {
    assert.equal(taskStreamEvents[3].reason, "completed");
  }

  const terminalEvents: TaskStreamEvent[] = [];
  for await (const event of client.streamWorkerTask("demo", "w1", "task-2")) {
    terminalEvents.push(event);
  }
  assert.deepEqual(
    terminalEvents.map((e) => e.type),
    ["snapshot", "end"],
  );
  if (terminalEvents[1]?.type === "end") {
    assert.equal(terminalEvents[1].reason, "terminal");
  }

  const streamEvents: ConversationStreamEvent[] = [];
  for await (const event of client.streamConversation("demo", "router", { lastEventId: "4" })) {
    streamEvents.push(event);
  }
  assert.equal(calls.at(-1)?.headers.get("last-event-id"), "4");
  assert.equal(streamEvents[0]?.type, "snapshot");
  if (streamEvents[0]?.type === "snapshot") {
    assert.equal(streamEvents[0].eventId, "5");
  }
  assert.equal(streamEvents[1]?.type, "patch");
  if (streamEvents[1]?.type === "patch") {
    assert.equal(streamEvents[1].eventId, "6");
  }
});

test("protocol 4C schemas and EeveeClient methods validate providers, auth, models, mcp, settings, config, and projects", async () => {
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
    maxActiveWorkers: 4,
    backgroundAfterMs: 15_000,
    routerContextTokens: 64_000,
    idleHibernateMs: 300_000,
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
    token: "tok-4c",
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
    {
      ok: true,
    },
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
  assert.deepEqual(await client.patchSettings({ maxActiveWorkers: 4 }), settings);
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

test("protocol 3B model management schemas and client methods preserve typed payloads and escaped model ids", async () => {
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

test("protocol 4B schemas and EeveeClient methods validate Skills, MCP OAuth/logs, and project MCP", async () => {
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
  assert.equal(
    compile(SkillDiagnosticSchema).check({ type: "collision", message: "dup", path: "/a" }),
    true,
  );
  assert.equal(
    compile(SkillDiagnosticSchema).check({ type: "info", message: "x", path: "/a" }),
    false,
  );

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
  assert.equal(
    compile(SkillsListResponseSchema).check({
      skills: [],
      diagnostics: [],
      globalPolicy: {},
    }),
    true,
  );
  assert.equal(compile(PutSkillsPolicyRequestSchema).check({ policy: null }), true);
  assert.equal(compile(PutSkillsPolicyRequestSchema).check({ policy: { pdf: "disabled" } }), true);

  const checkMcpStatus = compile(McpServerStatusSchema);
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
    assert.equal(checkMcpStatus.check(status), true);
  }
  assert.equal(checkMcpStatus.check("unknown"), false);

  assert.equal(compile(McpExposureSchema).check("codemode"), true);
  assert.equal(compile(McpExposureSchema).check("hidden"), true);
  assert.equal(compile(McpExposureSchema).check("none"), false);
  assert.equal(compile(McpServerRolesSchema).check({ router: true, worker: false }), true);
  assert.equal(
    compile(McpServerToolSummarySchema).check({
      name: "search",
      description: "Search docs",
      exposure: "deferred",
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
    exposure: "codemode" as const,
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
  assert.equal(
    compile(StartMcpOAuthResponseSchema).check({ sessionId: "s1", server: "remote" }),
    true,
  );
  assert.equal(
    compile(McpOAuthInputRequestSchema).check({ redirectUrl: "http://127.0.0.1:9999/cb?code=1" }),
    true,
  );
  assert.equal(
    compile(McpOAuthEventSchema).check({
      type: "auth_url",
      url: "https://auth.example.com/authorize",
      redirectUrl: "http://127.0.0.1:1234/callback",
      instructions: "Open URL",
    }),
    true,
  );
  assert.equal(
    compile(McpOAuthEventSchema).check({ type: "progress", message: "Exchanging" }),
    true,
  );
  assert.equal(compile(McpOAuthEventSchema).check({ type: "complete" }), true);
  assert.equal(
    compile(McpOAuthEventSchema).check({ type: "error", code: "login_failed", message: "boom" }),
    true,
  );

  const projectMcpState = {
    globalServers: { docs: { command: "docs-mcp" } },
    projectServers: { docs: { enabled: false }, local: { command: "local-mcp" } },
    effectiveServers: {
      docs: { command: "docs-mcp", enabled: false },
      local: { command: "local-mcp" },
    },
    status: [extendedSnapshot],
  };
  assert.equal(compile(ProjectMcpStateResponseSchema).check(projectMcpState), true);

  assert.equal(
    compile(ConfigBundleSchema).check({
      version: 1,
      settings: {},
      modelProfiles: { profiles: [] },
      mcpServers: {},
      skillsPolicy: { pdf: "disabled" },
    }),
    true,
  );

  const calls: { method: string; pathname: string; body?: string }[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    token: "tok-4b-skills-mcp",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      assert.ok(url.pathname.startsWith("/api/"), `expected /api/ prefix, got ${url.pathname}`);
      const apiPath = url.pathname.slice(4);
      calls.push({
        method,
        pathname: apiPath,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (apiPath === "/skills" || apiPath === "/skills/policy") {
        return Response.json(skillsList);
      }
      if (apiPath === "/projects/demo/skills" || apiPath === "/projects/demo/skills/policy") {
        return Response.json(skillsList);
      }
      if (apiPath === "/mcp/servers/remote/logs") {
        return Response.json(logsResp);
      }
      if (apiPath === "/mcp/servers/remote/oauth/login") {
        return Response.json({ sessionId: "oa-1", server: "remote" }, { status: 201 });
      }
      if (apiPath === "/mcp/servers/remote/oauth/login/oa-1/stream") {
        return sseResponse([
          `event: auth_url\ndata: ${JSON.stringify({ type: "auth_url", url: "https://a.example", redirectUrl: "http://127.0.0.1/cb" })}\n\n`,
          `event: progress\ndata: ${JSON.stringify({ type: "progress", message: "Exchanging" })}\n\n`,
          `event: complete\ndata: ${JSON.stringify({ type: "complete" })}\n\n`,
        ]);
      }
      if (
        apiPath === "/mcp/servers/remote/oauth/login/oa-1/input" ||
        apiPath === "/mcp/servers/remote/oauth/login/oa-1/cancel" ||
        apiPath === "/mcp/servers/remote/oauth"
      ) {
        return Response.json({ ok: true });
      }
      if (apiPath === "/projects/demo/mcp" || apiPath === "/projects/demo/mcp/servers/local") {
        return Response.json(projectMcpState);
      }
      if (apiPath === "/projects/demo/mcp/reconnect") {
        return Response.json({ status: [extendedSnapshot] });
      }
      if (apiPath === "/projects/demo/mcp/servers/local/logs") {
        return Response.json({ server: "local", lines: ["local-log"] });
      }
      return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
    },
  });

  assert.deepEqual(await client.listSkills(), skillsList);
  assert.deepEqual(await client.putSkillsPolicy({ policy: { pdf: "disabled" } }), skillsList);
  assert.deepEqual(await client.skills("demo").list(), skillsList);
  assert.deepEqual(await client.skills("demo").putPolicy({ policy: null }), skillsList);
  assert.deepEqual(await client.getMcpLogs("remote"), logsResp);
  assert.deepEqual(await client.startMcpOAuth("remote"), { sessionId: "oa-1", server: "remote" });

  const oauthEvents = [];
  for await (const evt of client.streamMcpOAuth("remote", "oa-1")) {
    oauthEvents.push(evt);
  }
  assert.deepEqual(
    oauthEvents.map((evt) => evt.type),
    ["auth_url", "progress", "complete"],
  );

  assert.deepEqual(
    await client.submitMcpOAuthInput("remote", "oa-1", {
      redirectUrl: "http://127.0.0.1/cb?code=1",
    }),
    { ok: true },
  );
  assert.deepEqual(await client.cancelMcpOAuth("remote", "oa-1"), { ok: true });
  assert.deepEqual(await client.logoutMcpOAuth("remote"), { ok: true });
  assert.deepEqual(await client.mcp("demo").getState(), projectMcpState);
  assert.deepEqual(
    await client.mcp("demo").putConfig({ servers: { local: { command: "local-mcp" } } }),
    projectMcpState,
  );
  assert.deepEqual(
    await client.mcp("demo").upsertServer("local", { config: { command: "local-mcp" } }),
    projectMcpState,
  );
  assert.deepEqual(await client.mcp("demo").deleteServer("local"), projectMcpState);
  assert.deepEqual(await client.mcp("demo").reconnect({ server: "local" }), {
    status: [extendedSnapshot],
  });
  assert.deepEqual(await client.mcp("demo").getLogs("local"), {
    server: "local",
    lines: ["local-log"],
  });
  assert.equal(
    calls.some((c) => c.pathname === "/projects/demo/skills/policy"),
    true,
  );
  assert.equal(
    calls.some((c) => c.pathname === "/mcp/servers/remote/oauth"),
    true,
  );
  assert.equal(
    calls.some((c) => c.pathname === "/projects/demo/mcp/servers/local/logs"),
    true,
  );
});

test("EeveeClient project-scoped MCP OAuth methods hit expected routes, bodies, and SSE streams", async () => {
  const calls: { method: string; pathname: string; body?: string }[] = [];
  let streamMode: "complete" | "error" = "complete";

  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    token: "tok-proj-oauth",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      assert.ok(url.pathname.startsWith("/api/"), `expected /api/ prefix, got ${url.pathname}`);
      const apiPath = url.pathname.slice(4);
      calls.push({
        method,
        pathname: apiPath,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (method === "POST" && apiPath === "/projects/proj-1/mcp/servers/srv%20one/oauth/login") {
        return Response.json({ sessionId: "poa-1", server: "srv one" }, { status: 201 });
      }
      if (
        method === "GET" &&
        apiPath === "/projects/proj-1/mcp/servers/srv%20one/oauth/login/poa-1/stream"
      ) {
        if (streamMode === "error") {
          return sseResponse([
            `event: error\ndata: ${JSON.stringify({ type: "error", code: "login_cancelled", message: "Cancelled" })}\n\n`,
          ]);
        }
        return sseResponse([
          `event: auth_url\ndata: ${JSON.stringify({
            type: "auth_url",
            url: "https://auth.example/proj",
            redirectUrl: "http://127.0.0.1:4321/callback",
            instructions: "Sign in",
          })}\n\n`,
          `event: progress\ndata: ${JSON.stringify({ type: "progress", message: "Exchanging" })}\n\n`,
          `event: complete\ndata: ${JSON.stringify({ type: "complete" })}\n\n`,
        ]);
      }
      if (
        method === "POST" &&
        apiPath === "/projects/proj-1/mcp/servers/srv%20one/oauth/login/poa-1/input"
      ) {
        return Response.json({ ok: true });
      }
      if (
        method === "POST" &&
        apiPath === "/projects/proj-1/mcp/servers/srv%20one/oauth/login/poa-1/cancel"
      ) {
        return Response.json({ ok: true });
      }
      if (method === "DELETE" && apiPath === "/projects/proj-1/mcp/servers/srv%20one/oauth") {
        return Response.json({ ok: true });
      }
      return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
    },
  });

  assert.deepEqual(await client.mcp("proj-1").startOAuth("srv one"), {
    sessionId: "poa-1",
    server: "srv one",
  });

  const events = [];
  for await (const evt of client.mcp("proj-1").streamOAuth("srv one", "poa-1")) {
    events.push(evt);
  }
  assert.deepEqual(
    events.map((evt) => evt.type),
    ["auth_url", "progress", "complete"],
  );

  streamMode = "error";
  const errEvents = [];
  for await (const evt of client.mcp("proj-1").streamOAuth("srv one", "poa-1")) {
    errEvents.push(evt);
  }
  assert.deepEqual(errEvents, [{ type: "error", code: "login_cancelled", message: "Cancelled" }]);

  assert.deepEqual(
    await client.mcp("proj-1").submitOAuthInput("srv one", "poa-1", {
      redirectUrl: "http://127.0.0.1:4321/callback?code=abc",
    }),
    { ok: true },
  );
  assert.equal(
    calls.at(-1)?.body,
    JSON.stringify({ redirectUrl: "http://127.0.0.1:4321/callback?code=abc" }),
  );
  assert.deepEqual(await client.mcp("proj-1").cancelOAuth("srv one", "poa-1"), { ok: true });
  assert.deepEqual(await client.mcp("proj-1").logoutOAuth("srv one"), { ok: true });

  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.pathname}`),
    [
      "POST /projects/proj-1/mcp/servers/srv%20one/oauth/login",
      "GET /projects/proj-1/mcp/servers/srv%20one/oauth/login/poa-1/stream",
      "GET /projects/proj-1/mcp/servers/srv%20one/oauth/login/poa-1/stream",
      "POST /projects/proj-1/mcp/servers/srv%20one/oauth/login/poa-1/input",
      "POST /projects/proj-1/mcp/servers/srv%20one/oauth/login/poa-1/cancel",
      "DELETE /projects/proj-1/mcp/servers/srv%20one/oauth",
    ],
  );
});

test("EeveeClient scoped mcp() and skills() sub-clients dispatch global and project routes", async () => {
  const calls: { method: string; pathname: string; body?: string }[] = [];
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
  const skillsList = {
    skills: [],
    diagnostics: [],
    globalPolicy: { pdf: "model" as const },
  };

  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    token: "scoped-tok",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      assert.ok(url.pathname.startsWith("/api/"), `expected /api/ prefix, got ${url.pathname}`);
      const apiPath = url.pathname.slice(4);
      calls.push({
        method,
        pathname: apiPath,
        body: typeof init?.body === "string" ? init.body : undefined,
      });

      if (apiPath === "/mcp" || apiPath === "/mcp/servers/srv%20a") {
        return Response.json(globalMcpState);
      }
      if (apiPath === "/mcp/reconnect" || apiPath === "/projects/proj%201/mcp/reconnect") {
        return Response.json({ status: globalMcpState.status });
      }
      if (apiPath === "/mcp/servers/srv%20a/logs") {
        return Response.json({ server: "srv a", lines: ["g1"] });
      }
      if (apiPath === "/mcp/servers/srv%20a/oauth/login") {
        return Response.json({ sessionId: "gs1", server: "srv a" }, { status: 201 });
      }
      if (apiPath === "/mcp/servers/srv%20a/oauth/login/gs1/stream") {
        return sseResponse([`event: complete\ndata: ${JSON.stringify({ type: "complete" })}\n\n`]);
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
      if (apiPath === "/projects/proj%201/mcp/servers/srv%20a/oauth/login") {
        return Response.json({ sessionId: "ps1", server: "srv a" }, { status: 201 });
      }
      if (apiPath === "/projects/proj%201/mcp/servers/srv%20a/oauth/login/ps1/stream") {
        return sseResponse([
          `event: error\ndata: ${JSON.stringify({ type: "error", code: "denied", message: "No" })}\n\n`,
        ]);
      }
      if (
        apiPath.endsWith("/oauth/login/gs1/input") ||
        apiPath.endsWith("/oauth/login/gs1/cancel") ||
        apiPath.endsWith("/oauth") ||
        apiPath.endsWith("/oauth/login/ps1/input") ||
        apiPath.endsWith("/oauth/login/ps1/cancel")
      ) {
        return Response.json({ ok: true });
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
  const dynamicId: string | undefined = "proj 1";
  const dynamicMcp: ScopedMcpClient = client.mcp(dynamicId);
  const globalSkills: ScopedSkillsClient = client.skills();
  const projSkills: ScopedSkillsClient = client.skills("proj 1");

  assert.deepEqual(await globalMcp.getState(), globalMcpState);
  assert.deepEqual(await globalMcp.putConfig({ servers: globalMcpState.servers }), globalMcpState);
  assert.deepEqual(
    await globalMcp.upsertServer("srv a", { config: { command: "docs-mcp" } }),
    globalMcpState,
  );
  assert.deepEqual(await globalMcp.deleteServer("srv a"), globalMcpState);
  assert.deepEqual(await globalMcp.reconnect({ server: "srv a" }), {
    status: globalMcpState.status,
  });
  assert.deepEqual(await globalMcp.getLogs("srv a"), { server: "srv a", lines: ["g1"] });
  assert.deepEqual(await globalMcp.startOAuth("srv a"), { sessionId: "gs1", server: "srv a" });
  const globalOAuthEvents = [];
  for await (const evt of globalMcp.streamOAuth("srv a", "gs1")) globalOAuthEvents.push(evt);
  assert.deepEqual(globalOAuthEvents, [{ type: "complete" }]);
  assert.deepEqual(
    await globalMcp.submitOAuthInput("srv a", "gs1", { redirectUrl: "http://127.0.0.1/cb" }),
    { ok: true },
  );
  assert.deepEqual(await globalMcp.cancelOAuth("srv a", "gs1"), { ok: true });
  assert.deepEqual(await globalMcp.logoutOAuth("srv a"), { ok: true });

  assert.deepEqual(await dynamicMcp.getState(), projectMcpState);
  assert.deepEqual(
    await projMcp.putConfig({ servers: { docs: { enabled: false } } }),
    projectMcpState,
  );
  assert.deepEqual(
    await projMcp.upsertServer("srv a", { config: { enabled: false } }),
    projectMcpState,
  );
  assert.deepEqual(await projMcp.deleteServer("srv a"), projectMcpState);
  assert.deepEqual(await projMcp.reconnect(), { status: globalMcpState.status });
  assert.deepEqual(await projMcp.getLogs("srv a"), { server: "srv a", lines: ["p1"] });
  assert.deepEqual(await projMcp.startOAuth("srv a"), { sessionId: "ps1", server: "srv a" });
  const projOAuthEvents = [];
  for await (const evt of projMcp.streamOAuth("srv a", "ps1")) projOAuthEvents.push(evt);
  assert.deepEqual(projOAuthEvents, [{ type: "error", code: "denied", message: "No" }]);
  assert.deepEqual(
    await projMcp.submitOAuthInput("srv a", "ps1", { redirectUrl: "http://127.0.0.1/cb" }),
    { ok: true },
  );
  assert.deepEqual(await projMcp.cancelOAuth("srv a", "ps1"), { ok: true });
  assert.deepEqual(await projMcp.logoutOAuth("srv a"), { ok: true });

  assert.deepEqual(await globalSkills.list(), skillsList);
  assert.deepEqual(await globalSkills.putPolicy({ policy: { pdf: "disabled" } }), skillsList);
  assert.deepEqual(await projSkills.list(), skillsList);
  assert.deepEqual(await projSkills.putPolicy({ policy: null }), skillsList);

  assert.equal(
    calls.some((c) => c.pathname === "/projects/proj%201/mcp"),
    true,
  );
  assert.equal(
    calls.some((c) => c.pathname === "/projects/proj%201/skills/policy"),
    true,
  );
});

test("conversation doc and notice parsers, task helpers, and tightened MCP schemas behave accurately", () => {
  assert.deepEqual(THINKING_LEVELS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(MCP_EXPOSURES, ["deferred", "direct", "codemode", "hidden"]);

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
  assert.deepEqual(parseLiveDocPayload({}), {});
  assert.equal(parseLiveDocPayload(undefined), undefined);
  assert.equal(parseLiveDocPayload("not-object"), undefined);
  assert.equal(
    parseLiveDocPayload({ tools: [{ callId: "c1", name: "bash", status: "bogus" }] }),
    undefined,
  );

  const inboxDoc = {
    items: [
      { id: 1, mode: "steer", content: "redirect", onAbort: "keep" },
      { id: 2, mode: "followUp", content: [{ type: "text", text: "after" }] },
      { id: 3, mode: "write", entry: { kind: "pi.reset" } },
    ],
  };
  assert.equal(compile(InboxDocPayloadSchema).check(inboxDoc), true);
  assert.deepEqual(parseInboxDocPayload(inboxDoc), inboxDoc);
  assert.equal(
    parseInboxDocPayload({ items: [{ id: "bad", mode: "steer", content: "x" }] }),
    undefined,
  );

  const agentDoc = {
    model: { provider: "openai", modelId: "gpt-4o" },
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
  assert.equal(parseAgentDocPayload(null), undefined);

  const failedNotice = {
    type: "worker_failed",
    workerId: "worker-a1b2c3",
    workerName: "builder",
    ticketId: "ticket-8k2m9p",
    taskId: 7,
    reason: "model_error",
    detail: "timeout",
  };
  const handoffNotice = {
    type: "handoff",
    workerId: "worker-a1b2c3",
    workerName: "builder",
    ticketId: "ticket-8k2m9p",
    answerEntryId: 9,
  };
  const ticketUpdatedNotice = {
    type: "ticket_updated",
    ticketId: "ticket-8k2m9p",
    title: "Updated Spec",
  };
  const answerNotice = { type: "question_answered", questionId: "q1", answers: ["yes"] };

  assert.equal(compile(TicketUpdatedNoticeDataSchema).check(ticketUpdatedNotice), true);
  for (const notice of [failedNotice, handoffNotice, ticketUpdatedNotice, answerNotice]) {
    assert.equal(compile(NoticeDataSchema).check(notice), true);
    assert.deepEqual(parseNoticeData(notice), notice);
  }
  assert.equal(
    parseNoticeData({ type: "worker_message", workerId: "worker-a1b2c3", workerName: "builder" }),
    undefined,
  );
  assert.equal(parseNoticeData({ type: "unknown" }), undefined);
  assert.equal(parseNoticeData({ type: "handoff", workerId: "bad", workerName: "x" }), undefined);

  const taskNote = {
    taskId: "task-1",
    status: "completed",
    command: "npm test",
    exitCode: 0,
  };
  assert.equal(compile(TaskNotificationDataSchema).check(taskNote), true);
  assert.deepEqual(parseTaskNotificationData(taskNote), taskNote);
  assert.equal(
    parseTaskNotificationData({ taskId: "", status: "completed", command: "x" }),
    undefined,
  );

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
  assert.equal(regexMatcher("ok"), false);
  assert.throws(() => buildTaskLineMatcher(""), /must not be empty/);
  assert.throws(() => buildTaskLineMatcher("/[unclosed/"), /Invalid filter regular expression/);

  const checkStdio = compile(McpStdioServerConfigSchema);
  const checkHttp = compile(McpHttpServerConfigSchema);
  const checkConfig = compile(McpServerConfigSchema);
  const checkOverride = compile(McpServerOverrideSchema);
  const checkEntry = compile(McpServerEntryInputSchema);
  const checkOAuth = compile(McpOAuthConfigSchema);

  assert.equal(
    checkStdio.check({
      type: "stdio",
      command: "npx",
      args: ["-y", "docs-mcp"],
      env: { TOKEN: "1" },
      cwd: "/ws",
      exposure: "codemode-deferred",
      toolExposure: { search: "codemode-deferred", ping: "direct" },
      roles: { router: true, worker: false },
      timeout: 1.5,
      enabled: true,
      description: "Docs",
    }),
    true,
  );
  assert.equal(
    checkHttp.check({
      type: "streamable-http",
      url: "https://docs.example/mcp",
      headers: { Authorization: "Bearer tok" },
      oauth: { clientId: "cid", callbackPort: 8080, clientRegistration: "dcr" },
      exposure: "codemode",
    }),
    true,
  );
  assert.equal(checkHttp.check({ type: "http", url: "http://127.0.0.1:8080/mcp" }), true);
  assert.equal(checkOAuth.check({ callbackPort: 70000 }), false);

  assert.equal(checkConfig.check({ command: "docs-mcp" }), true);
  assert.equal(checkConfig.check({ url: "https://docs.example/mcp" }), true);
  assert.equal(checkConfig.check({ enabled: false }), false);

  assert.equal(checkOverride.check({}), true);
  assert.equal(checkOverride.check({ enabled: false, roles: { router: false } }), true);
  assert.equal(checkOverride.check({ command: "x" }), false);

  assert.equal(checkEntry.check({}), true);
  assert.equal(checkEntry.check({ enabled: false }), true);
  assert.equal(checkEntry.check({ command: "docs-mcp", exposure: "direct" }), true);
  assert.equal(
    checkEntry.check({ type: "streamable-http", url: "https://docs.example/mcp" }),
    true,
  );
  assert.equal(checkEntry.check({ command: "docs-mcp", url: "https://docs.example/mcp" }), false);
  assert.equal(checkEntry.check({ type: "sse", url: "https://docs.example/mcp" }), false);
  assert.equal(checkEntry.check({ command: "docs-mcp", exposure: "invalid" }), false);
  assert.equal(checkEntry.check({ command: "docs-mcp", roles: { dreamer: true } }), false);
  assert.equal(checkEntry.check({ command: "docs-mcp", timeout: 0 }), false);
  assert.equal(checkEntry.check({ command: "docs-mcp", unknownProp: 1 }), false);
  assert.equal(
    compile(PutMcpConfigRequestSchema).check({
      servers: { bad: { command: "x", exposure: "no" } },
    }),
    false,
  );
  assert.equal(
    compile(UpsertMcpServerRequestSchema).check({ config: { command: "x", url: "https://y" } }),
    false,
  );
});

test("global vs project MCP schemas, partial model cost, DeltaOpSchema, and parseOptionalWithSchema enforce exact wire shapes", () => {
  const checkPutGlobal = compile(PutGlobalMcpConfigRequestSchema);
  const checkUpsertGlobal = compile(UpsertGlobalMcpServerRequestSchema);
  const checkPutProject = compile(PutMcpConfigRequestSchema);
  const checkUpsertProject = compile(UpsertMcpServerRequestSchema);
  const checkGlobalState = compile(McpStateResponseSchema);
  const checkProjectState = compile(ProjectMcpStateResponseSchema);
  const checkBundle = compile(ConfigBundleSchema);

  assert.equal(checkPutGlobal.check({ servers: { docs: { command: "docs-mcp" } } }), true);
  assert.equal(checkPutGlobal.check({ servers: { docs: {} } }), false);
  assert.equal(checkPutGlobal.check({ servers: { docs: { enabled: false } } }), false);
  assert.equal(checkUpsertGlobal.check({ config: { url: "https://docs.example/mcp" } }), true);
  assert.equal(checkUpsertGlobal.check({ config: {} }), false);
  assert.equal(checkUpsertGlobal.check({ config: { exposure: "direct" } }), false);

  assert.equal(checkPutProject.check({ servers: { docs: {} } }), true);
  assert.equal(checkPutProject.check({ servers: { docs: { enabled: false } } }), true);
  assert.equal(checkUpsertProject.check({ config: {} }), true);
  assert.equal(checkUpsertProject.check({ config: { roles: { router: false } } }), true);

  assert.equal(checkGlobalState.check({ servers: { docs: {} }, status: [] }), false);
  assert.equal(
    checkProjectState.check({
      globalServers: { docs: {} },
      projectServers: {},
      effectiveServers: { docs: { command: "docs-mcp" } },
      status: [],
    }),
    false,
  );
  assert.equal(
    checkProjectState.check({
      globalServers: { docs: { command: "docs-mcp" } },
      projectServers: { docs: { enabled: false } },
      effectiveServers: { docs: {} },
      status: [],
    }),
    false,
  );
  assert.equal(
    checkBundle.check({
      version: 1,
      settings: {},
      modelProfiles: { profiles: [] },
      mcpServers: { docs: {} },
    }),
    false,
  );

  const checkPartialCost = compile(PartialModelCostSchema);
  const checkUpsertModel = compile(UpsertProviderModelRequestSchema);
  assert.equal(checkPartialCost.check({ output: 12.5 }), true);
  assert.equal(
    checkPartialCost.check({
      input: 1,
      output: 2,
      cacheRead: 0.5,
      cacheWrite: 1.5,
      tiers: [{ input: 2, output: 4, cacheRead: 1, cacheWrite: 2, inputTokensAbove: 200_000 }],
    }),
    true,
  );
  assert.equal(checkPartialCost.check({ input: "1" }), false);
  assert.equal(checkPartialCost.check({ extra: 1 }), false);
  assert.equal(checkUpsertModel.check({ cost: { output: 5 } }), true);
  assert.equal(checkUpsertModel.check({ cost: null }), true);
  assert.equal(checkUpsertModel.check({ cost: { unknown: 1 } }), false);

  assert.deepEqual(parseOptionalWithSchema(OkResponseSchema, { ok: true }), { ok: true });
  assert.equal(parseOptionalWithSchema(OkResponseSchema, { ok: false }), undefined);

  const checkOp = compile(DeltaOpSchema);
  const checkPatch = compile(ConversationPatchEventSchema);
  assert.equal(checkOp.check(["r", { a: [1, "x", null, true] }]), true);
  assert.equal(checkOp.check(["s", ["docs", "pi.live", 0], { ok: true }]), true);
  assert.equal(checkOp.check(["d", ["docs", "pi.live"]]), true);
  assert.equal(checkOp.check(["a", ["docs", "text"], "hello"]), true);
  assert.equal(checkOp.check(["t", ["docs", "text"], 3]), true);
  assert.equal(checkOp.check(["p", [], 0, 1, [{ id: 1 }]]), true);
  assert.equal(checkOp.check(["m", ["entries"], [1, 0]]), true);

  assert.equal(checkOp.check(["s", [], "root"]), false);
  assert.equal(checkOp.check(["d", []]), false);
  assert.equal(checkOp.check(["a", ["__proto__", "x"], "bad"]), false);
  assert.equal(checkOp.check(["s", ["constructor", "x"], 1]), false);
  assert.equal(checkOp.check(["s", ["prototype"], 1]), false);
  assert.equal(checkOp.check(["s", [-1], 1]), false);
  assert.equal(checkOp.check(["a", ["k"], 123]), false);
  assert.equal(checkOp.check(["t", ["k"], -1]), false);
  assert.equal(checkOp.check(["p", ["k"], -1, 0, []]), false);
  assert.equal(checkOp.check(["m", ["k"], [0, 0]]), false);
  assert.equal(checkOp.check(["z", ["k"]]), false);
  assert.equal(checkPatch.check({ ops: [["s", ["__proto__"], true]], retired: false }), false);
});

test("shared query schemas, validateTaskReadOptions, mcp-codec, and provider-codec helpers behave accurately", () => {
  const checkEntriesQuery = compile(EntriesQuerySchema);
  assert.equal(
    checkEntriesQuery.check({ order: "descending", limit: 500, minEntryId: 1, cursor: "" }),
    true,
  );
  assert.equal(checkEntriesQuery.check({ limit: 0 }), false);
  assert.equal(checkEntriesQuery.check({ limit: 501 }), false);
  assert.equal(checkEntriesQuery.check({ minEntryId: 0 }), false);

  const checkListTasksQuery = compile(ListWorkerTasksQuerySchema);
  assert.equal(checkListTasksQuery.check({ status: "active", limit: 100 }), true);
  assert.equal(checkListTasksQuery.check({ limit: 101 }), false);

  const checkStreamTaskQuery = compile(StreamWorkerTaskQuerySchema);
  assert.equal(checkStreamTaskQuery.check({ mode: "tail", bytes: 1, sinceBytes: 0 }), true);
  assert.equal(checkStreamTaskQuery.check({ bytes: 0 }), false);
  assert.equal(checkStreamTaskQuery.check({ sinceBytes: -1 }), false);

  const checkReadTaskQuery = compile(ReadWorkerTaskQuerySchema);
  assert.equal(
    checkReadTaskQuery.check({
      mode: "head",
      bytes: 256,
      sinceBytes: 0,
      endByte: 1024,
      filter: "err",
      contextLines: 5,
    }),
    true,
  );
  assert.equal(checkReadTaskQuery.check({ filter: "" }), false);
  assert.equal(checkReadTaskQuery.check({ contextLines: 6 }), false);

  const checkModelsQuery = compile(ModelsQuerySchema);
  assert.equal(checkModelsQuery.check({ provider: "openai", available: true }), true);
  assert.equal(checkModelsQuery.check({ provider: "" }), false);

  const checkWindowQuery = compile(WindowQuerySchema);
  assert.equal(checkWindowQuery.check({ from: 1, min: 10, max: 50 }), true);
  assert.equal(checkWindowQuery.check({ from: 0 }), false);

  assert.equal(validateTaskReadOptions({}), undefined);
  assert.equal(validateTaskReadOptions({ filter: "" }), undefined);
  const matcher = validateTaskReadOptions({ filter: "/warn-\\d+/i", contextLines: 5 });
  assert.equal(matcher?.("WARN-7"), true);
  assert.equal(matcher?.("ok"), false);
  assert.throws(() => validateTaskReadOptions({ contextLines: 1 }), /contextLines requires filter/);
  assert.throws(() => validateTaskReadOptions({ contextLines: 0 }), /contextLines requires filter/);
  assert.throws(
    () => validateTaskReadOptions({ filter: "ok", contextLines: -1 }),
    /Invalid contextLines/,
  );
  assert.throws(
    () => validateTaskReadOptions({ filter: "ok", contextLines: 6 }),
    /Invalid contextLines/,
  );
  assert.throws(
    () => validateTaskReadOptions({ filter: "ok", contextLines: 1.5 }),
    /Invalid contextLines/,
  );
  assert.throws(
    () => validateTaskReadOptions({ filter: "/[unclosed/" }),
    /Invalid filter regular expression/,
  );

  assert.equal(MCP_SERVER_NAME_RE.test("my-mcp_1"), true);
  assert.equal(MCP_SERVER_NAME_RE.test("bad name"), false);
  assert.equal(DEFAULT_MCP_EXPOSURE, "codemode");
  assert.equal(parseMcpExposure("codemode-deferred"), "codemode");
  assert.equal(parseMcpExposure("direct"), "direct");
  assert.equal(parseMcpExposure("bogus"), undefined);
  assert.equal(normalizeMcpExposure("codemode-deferred"), "codemode");
  assert.equal(normalizeMcpExposure("direct"), "direct");
  assert.equal(normalizeMcpExposure("bogus"), "codemode");
  assert.equal(compile(McpServerRolesInputSchema).check({ router: false }), true);
  assert.equal(compile(McpServerRolesInputSchema).check({ dreamer: true }), false);
  assert.equal(isMcpOverrideEntry(undefined), false);
  assert.equal(isMcpOverrideEntry({}), true);
  assert.equal(isMcpOverrideEntry({ enabled: false }), true);
  assert.equal(isMcpOverrideEntry({ command: "npx" }), false);
  assert.equal(isMcpHttpConfig({ url: "https://x.test/mcp" }), true);
  assert.equal(isMcpHttpConfig({ type: "streamable-http", url: "https://x.test/mcp" }), true);
  assert.equal(isMcpHttpConfig({ command: "npx" }), false);
  assert.equal(isMcpStdioConfig({ command: "npx" }), true);
  assert.equal(isMcpStdioConfig({ type: "stdio", command: "npx" }), true);
  assert.equal(isMcpStdioConfig({ url: "https://x.test/mcp" }), false);

  assert.equal(
    mcpConnectionFieldsMatch(
      {
        command: "npx",
        args: ["-y", "srv"],
        env: { B: "2", A: "1" },
        enabled: false,
        description: "Changed desc",
        timeout: 99,
        exposure: "hidden",
        toolExposure: { ping: "direct" },
        roles: { router: false, worker: false },
      },
      {
        command: "npx",
        args: ["-y", "srv"],
        env: { A: "1", B: "2" },
        enabled: true,
        description: "Orig desc",
        timeout: 10,
        exposure: "codemode",
        roles: { router: true, worker: true },
      },
    ),
    true,
  );
  assert.equal(
    mcpConnectionFieldsMatch(
      { type: "http", url: "https://x.test/mcp", headers: { X: "1" } },
      { url: "https://x.test/mcp", headers: { X: "1" } },
    ),
    false,
  );
  assert.equal(
    mcpConnectionFieldsMatch(
      { url: "https://x.test/mcp", oauth: { clientId: "a" } },
      { url: "https://x.test/mcp", oauth: { clientId: "b" } },
    ),
    false,
  );
  assert.equal(mcpConnectionFieldsMatch({ enabled: false }, { enabled: false }), false);

  assert.equal(validateProviderBaseUrl("   "), "Base URL is required");
  assert.equal(
    validateProviderBaseUrl(" https://x.test "),
    "Base URL must not have leading or trailing whitespace",
  );
  assert.equal(validateProviderBaseUrl("not-url"), "Base URL must be an absolute URL");
  assert.equal(validateProviderBaseUrl("file:///tmp/x"), "Base URL must use http or https");
  assert.equal(
    validateProviderBaseUrl("https://u:p@x.test/v1"),
    "Base URL must not contain credentials",
  );
  assert.equal(
    validateProviderBaseUrl("https://x.test/v1?a=1"),
    "Base URL must not contain a query string or fragment",
  );
  assert.equal(validateProviderBaseUrl("https://x.test/v1"), undefined);

  assert.equal(providerBaseUrlPlaceholder("anthropic-messages"), "https://api.anthropic.com");
  assert.equal(
    providerBaseUrlPlaceholder("azure-openai-responses"),
    "https://RESOURCE.openai.azure.com/openai/v1",
  );
  assert.equal(providerBaseUrlPlaceholder(undefined), "https://api.example.com/v1");

  assert.equal(
    modelCatalogUrl(new URL("https://api.anthropic.com"), "anthropic-messages").toString(),
    "https://api.anthropic.com/v1/models",
  );
  assert.equal(
    describeProviderConnectionUrl("https://api.anthropic.com", "anthropic-messages"),
    "https://api.anthropic.com/v1/models",
  );
  assert.equal(
    compile(ModelsConfigInputSchema).check({
      $schema: "https://example.com/models.schema.json",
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
  assert.equal(
    describeProviderConnectionUrl("https://gateway.test/v1/anthropic/", "anthropic-messages"),
    "https://gateway.test/v1/anthropic/models",
  );
  assert.equal(
    describeProviderConnectionUrl("https://gateway.test/v1/", "openai-completions"),
    "https://gateway.test/v1/models",
  );
  assert.equal(describeProviderConnectionUrl("bad-url"), undefined);
  assert.deepEqual(describeProviderConnectionNote("https://x.test/v1/v1", "openai-completions"), {
    text: "https://x.test/v1/v1/models",
    warning: true,
  });
});

test("EeveeClient exposes domain sub-clients with flat method parity and terminates SSE streams cleanly", async () => {
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    token: "subclient-tok",
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/health") {
        return Response.json({
          ok: true,
          protocolVersion: PROTOCOL_VERSION,
          engineVersion: "0.0.1",
        });
      }
      if (url.pathname === "/api/projects") {
        return Response.json({ projects: [] });
      }
      if (url.pathname === "/api/providers") {
        return Response.json({ providers: [] });
      }
      if (url.pathname === "/api/projects/demo/conversations/router/entries") {
        return Response.json({ entries: [] });
      }
      if (url.pathname === "/api/projects/demo/board/stream") {
        return sseResponse([
          `event: board\ndata: ${JSON.stringify({ workers: [], tickets: [], questions: [] })}\n\n`,
          `event: end\ndata: ${JSON.stringify({ reason: "closed" })}\n\n`,
          `event: board\ndata: ${JSON.stringify({ workers: [], tickets: [], questions: [] })}\n\n`,
        ]);
      }
      return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
    },
  });

  assert.equal(client instanceof EeveeClient, true);
  assert.equal(client.health, client.settings.health);
  assert.equal(client.listProjects, client.projects.listProjects);
  assert.equal(client.listProjectTasks, client.projects.listProjectTasks);
  assert.equal(client.streamAllBoards, client.projects.streamAllBoards);
  assert.equal(client.listEntries, client.conversations.listEntries);
  assert.equal(client.listProviders, client.providers.listProviders);
  assert.equal(client.listSkills, client.skills().list);
  assert.equal(client.getMcpState, client.mcp().getState);

  const { health } = client.settings;
  const { listProjects } = client.projects;
  const { listEntries } = client.conversations;
  const { listProviders } = client.providers;
  assert.equal((await health()).ok, true);
  assert.deepEqual(await listProjects(), { projects: [] });
  assert.deepEqual(await listEntries("demo", "router"), { entries: [] });
  assert.deepEqual(await listProviders(), { providers: [] });

  const boardEvents: BoardStreamEvent[] = [];
  for await (const evt of client.projects.streamBoard("demo")) {
    boardEvents.push(evt);
  }
  assert.deepEqual(boardEvents, [
    { type: "board", board: { workers: [], tickets: [], questions: [] } },
    { type: "end", reason: "closed" },
  ]);
});

test("Task 6 protocol schemas and client methods decode merge updates, project tasks, and multiplexed boards stream", async () => {
  assert.equal(
    compile(UpdateProjectRequestSchema).check({
      merge: true,
      tools: { router: { grep: true } },
    }),
    true,
  );
  assert.equal(
    compile(ProjectTaskItemSchema).check({
      id: "task-1",
      workerId: "worker-a1b2c3",
      command: "echo hi",
      status: "running",
      startedAt: 100,
    }),
    true,
  );
  assert.equal(
    compile(ListProjectTasksResponseSchema).check({
      tasks: [
        {
          id: "task-1",
          workerId: "worker-a1b2c3",
          command: "echo hi",
          status: "completed",
          exitCode: 0,
          startedAt: 100,
          endedAt: 200,
        },
      ],
    }),
    true,
  );
  const emptyBoard = { workers: [], tickets: [], questions: [] };
  assert.equal(compile(AllBoardsSnapshotEventSchema).check({ boards: { demo: emptyBoard } }), true);
  assert.equal(
    compile(AllBoardsUpdateEventSchema).check({ projectId: "demo", board: emptyBoard }),
    true,
  );
  assert.equal(compile(AllBoardsRemovedEventSchema).check({ projectId: "demo" }), true);

  const sampleTicket = {
    id: "ticket-8k2m9p",
    title: "Draft Spec",
    body: "## Overview",
    todos: [{ content: "Step 1", status: "pending" as const }],
    status: "draft" as const,
    createdAt: 100,
    updatedAt: 100,
  };

  const requests: { url: string; method: string; body?: string }[] = [];
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    token: "tok",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push({
        url: `${url.pathname}${url.search}`,
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      if (url.pathname === "/api/projects/demo/tasks") {
        return Response.json({
          tasks: [
            {
              id: "task-2",
              workerId: "worker-b2c3d4",
              command: "npm test",
              status: "running",
              startedAt: 200,
            },
          ],
        });
      }
      if (url.pathname === "/api/projects/demo/tickets" && init?.method === "POST") {
        return Response.json({ ticket: sampleTicket }, { status: 201 });
      }
      if (url.pathname === "/api/projects/demo/tickets/ticket-8k2m9p" && init?.method === "PATCH") {
        return Response.json({
          ticket: { ...sampleTicket, title: "Updated Spec", updatedAt: 150 },
        });
      }
      if (
        url.pathname === "/api/projects/demo/tickets/ticket-8k2m9p" &&
        init?.method === "DELETE"
      ) {
        return Response.json({ ok: true, id: "ticket-8k2m9p" });
      }
      if (url.pathname === "/api/boards/stream") {
        return sseResponse([
          `event: snapshot\ndata: ${JSON.stringify({ boards: { p1: emptyBoard } })}\n\n`,
          `event: board\ndata: ${JSON.stringify({ projectId: "p2", board: emptyBoard })}\n\n`,
          `event: removed\ndata: ${JSON.stringify({ projectId: "p1" })}\n\n`,
          `event: end\ndata: ${JSON.stringify({ reason: "closed" })}\n\n`,
          `event: board\ndata: ${JSON.stringify({ projectId: "ignored", board: emptyBoard })}\n\n`,
        ]);
      }
      return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
    },
  });

  const tasks = await client.listProjectTasks("demo", { status: "active", limit: 5 });
  assert.equal(tasks.tasks.length, 1);
  assert.equal(tasks.tasks[0]?.workerId, "worker-b2c3d4");
  assert.equal(requests[0]?.url, "/api/projects/demo/tasks?status=active&limit=5");

  const createdTicket = await client.createTicket("demo", {
    title: "Draft Spec",
    body: "## Overview",
    todos: [{ content: "Step 1", status: "pending" }],
  });
  assert.equal(createdTicket.ticket.id, "ticket-8k2m9p");
  assert.equal(requests[1]?.method, "POST");
  assert.equal(requests[1]?.url, "/api/projects/demo/tickets");

  const updatedTicket = await client.updateTicket("demo", "ticket-8k2m9p", {
    title: "Updated Spec",
  });
  assert.equal(updatedTicket.ticket.title, "Updated Spec");
  assert.equal(requests[2]?.method, "PATCH");
  assert.equal(requests[2]?.url, "/api/projects/demo/tickets/ticket-8k2m9p");

  const deletedTicket = await client.deleteTicket("demo", "ticket-8k2m9p");
  assert.deepEqual(deletedTicket, { ok: true, id: "ticket-8k2m9p" });
  assert.equal(requests[3]?.method, "DELETE");
  assert.equal(requests[3]?.url, "/api/projects/demo/tickets/ticket-8k2m9p");

  const allEvents: AllBoardsStreamEvent[] = [];
  for await (const evt of client.streamAllBoards()) {
    allEvents.push(evt);
  }
  assert.deepEqual(allEvents, [
    { type: "snapshot", boards: { p1: emptyBoard } },
    { type: "board", projectId: "p2", board: emptyBoard },
    { type: "removed", projectId: "p1" },
    { type: "end", reason: "closed" },
  ]);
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
    token: "tok",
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
      models: { router: { provider: "anthropic", modelId: "claude-sonnet-4" }, worker: null },
      tools: null,
      merge: false,
      routerInstructions: null,
      promptTemplates: null,
    }),
    true,
  );
});
