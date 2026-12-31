import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import {
  type ConversationStreamEvent,
  createEeveeClient,
  EeveeApiError,
  type ProjectEventsStreamEvent,
} from "../src/client.ts";
import {
  AnswerQuestionRequestSchema,
  API_PREFIX,
  agentStateOf,
  assertProviderBaseUrl,
  buildTaskLineMatcher,
  ConfigBundleSchema,
  CreateProjectRequestSchema,
  contextBudget,
  DeltaOpSchema,
  deepEqualJson,
  describeProviderConnectionNote,
  EngineSettingsPatchSchema,
  EngineSettingsSchema,
  EntriesQuerySchema,
  estimateTokens,
  extractContentText,
  extractContentThinking,
  extractContentToolCalls,
  inboxStateOf,
  isImageAttachment,
  isMcpOverrideEntry,
  isProjectImage,
  isSecretReference,
  isSensitiveHeaderName,
  liveStateOf,
  MARK_REFERENCE_LIMIT,
  MARK_TEXT_LIMIT,
  MarkRequestSchema,
  ModelSlotsPatchSchema,
  ModelSlotsSchema,
  mergeRedactedHeaders,
  mergeRedactedRecord,
  modelCatalogUrl,
  NoticeDataSchema,
  PROVIDER_BASE_URL_ERRORS,
  ProjectId,
  parseConfigBackup,
  parseNoticeData,
  partialTextOf,
  partialThinkingOf,
  partialToolCallsOf,
  providerBaseUrlPlaceholder,
  QuestionId,
  REDACTED_SECRET,
  ReadTaskQuerySchema,
  RouterMessageLookupSchema,
  redactEnvMap,
  redactHeaders,
  redactSecretValue,
  resolveRedactedSecret,
  SchemaValidationError,
  selectQueuedInputs,
  TicketId,
  TicketUpdateNoticeDataSchema,
  TreePageSchema,
  TreeQuerySchema,
  UpdateProjectRequestSchema,
  validateProviderBaseUrlCode,
  validateTaskReadOptions,
  WorkerReplyNoticeDataSchema,
} from "../src/index.ts";
import { serveFrames } from "./fake-web-socket.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);
const frame = (event: string, data: unknown) => ({ event, data });

const project = (n: number) =>
  ProjectId.parse(`p-f47ac10b-58cc-4372-a567-${String(n).padStart(12, "0")}`);
const demo = project(1);

test("ids and answers enforce their formats", () => {
  ok(ProjectId.schema, demo);
  bad(ProjectId.schema, "demo-1.a_b");
  bad(ProjectId.schema, "-bad");
  bad(ProjectId.schema, "a".repeat(65));
  ok(TicketId.schema, "t-17");
  bad(TicketId.schema, "worker-3");
  ok(QuestionId.schema, "q-42");
  bad(QuestionId.schema, "q-0");
  bad(QuestionId.schema, "q1");
  ok(AnswerQuestionRequestSchema, { answers: ["Use v3", "line one\nline two"] });
  bad(AnswerQuestionRequestSchema, { answers: ["Use v3", "  \n"] });
  bad(AnswerQuestionRequestSchema, { answers: [] });
});

test("content helpers and built-in doc selectors read live, inbox and agent state directly", () => {
  assert.equal(extractContentText("plain"), "plain");
  const blocks = [
    { type: "thinking", thinking: "step 1" },
    { type: "text", text: "line 1" },
    { type: "image", data: "abc", mimeType: "image/png" },
    { type: "text", text: "line 2" },
    { type: "thinking", thinking: "step 2" },
  ];
  assert.equal(extractContentText(blocks), "line 1\nline 2");
  assert.equal(extractContentThinking(blocks), "step 1\n\nstep 2");
  assert.equal(extractContentThinking("not-array"), "");
  const callsIn = [
    { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
    { type: "toolCall", id: "c2", name: "ls" },
    { type: "text", text: "ignore" },
  ];
  assert.deepEqual(extractContentToolCalls(callsIn), [
    { id: "c1", name: "read", arguments: { path: "a.ts" } },
    { id: "c2", name: "ls", arguments: {} },
  ]);
  assert.deepEqual(extractContentToolCalls(undefined), []);
  assert.equal(liveStateOf(undefined), undefined);
  assert.equal(liveStateOf({ docs: {} }), undefined);
  assert.deepEqual(inboxStateOf(undefined), { items: [] });
  assert.deepEqual(agentStateOf(undefined), {});

  const tool = { callId: "tc1", name: "bash", status: "running" as const };
  const nested = {
    callId: "tc1/c1",
    parentCallId: "tc1",
    parentTaskId: 10,
    taskId: 11,
    name: "read",
    status: "done" as const,
    arguments: { path: "a" },
    summary: { isError: false, durationMs: 42 },
  };
  const liveDoc = {
    run: { taskId: 7, inputs: [], turns: 3 },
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
      retry: { from: 400, at: 500, error: "rate limit" },
      deferred: { pollAt: 600 },
    },
    tools: [tool],
    nestedTools: [nested],
    compactions: [{ trigger: "manual" }],
    runFailure: { taskId: 7, inputs: [], reason: "model_error", detail: "503" },
  };
  const inboxDoc = {
    items: [
      { id: 1, mode: "steer", content: "focus on tests" },
      { id: 2, mode: "followUp", content: "handoff", entry: { kind: "eevee.notice" } },
      { id: 3, mode: "write", entry: { kind: "pi.reset" } },
      {
        id: 4,
        mode: "steer",
        content: "expanded",
        entry: {
          kind: "eevee.input",
          data: {
            text: "/hold test",
            annotations: [{ excerpt: "quoted text" }],
            files: Array(6).fill({ kind: "workspace", workspace: "ws-app", path: "x.png" }),
          },
        },
      },
    ],
  };
  const agentDoc = {
    model: { provider: "anthropic", modelId: "m1" },
    thinkingLevel: "high",
    cwd: "/repo",
  };
  const view = {
    conversation: { id: 1 },
    entries: [],
    docs: {
      "pi.live": liveDoc,
      "pi.inbox": inboxDoc,
      "pi.agent": agentDoc,
    },
  };
  const live = liveStateOf(view);
  assert.equal(live, liveDoc);
  assert.equal(live?.run?.turns, 3);
  assert.equal(live?.generation?.attempt, 2);
  assert.equal(partialTextOf(live), "Working on it");
  assert.equal(partialThinkingOf(live), "Checking files");
  assert.deepEqual(partialToolCallsOf(live), [
    { id: "tc1", name: "bash", arguments: { command: "npm test" } },
  ]);
  assert.deepEqual(live?.tools, [tool]);
  assert.deepEqual(live?.nestedTools, [nested]);
  assert.equal(live?.generation?.retry?.error, "rate limit");
  assert.equal(live?.generation?.retry?.at, 500);
  assert.equal(live?.generation?.deferred?.pollAt, 600);
  assert.deepEqual(selectQueuedInputs(inboxStateOf(view)), [
    { id: 1, mode: "steer", text: "focus on tests" },
    { id: 2, mode: "followUp", text: "handoff", entryKind: "eevee.notice" },
    {
      id: 4,
      mode: "steer",
      text: "/hold test",
      annotations: [{ excerpt: "quoted text" }],
      entryKind: "eevee.input",
      attachmentCount: 6,
    },
  ]);
  assert.equal(agentStateOf(view), agentDoc);
});

test("streaming text keeps the same agent and inbox document references", () => {
  const agent = {
    model: { provider: "demo", modelId: "writer" },
    compaction: { reserveTokens: 20_000, enabled: true },
  };
  const inbox = { items: [{ id: 1, mode: "steer", content: "hello" }] };
  const view = (text: string) => ({
    conversation: { id: 1 },
    entries: [],
    docs: {
      "pi.agent": agent,
      "pi.inbox": inbox,
      "pi.live": { generation: { attempt: 1, message: { role: "assistant", content: text } } },
    },
  });
  const before = view("A");
  const after = view("AB");
  assert.equal(partialTextOf(liveStateOf(after)), "AB");
  assert.equal(inboxStateOf(after), inboxStateOf(before));
  assert.equal(agentStateOf(after), agentStateOf(before));
  assert.deepEqual(agentStateOf(after).compaction, agent.compaction);
});

test("EeveeClient maps ApiError and streams project events and router deltas", async (t) => {
  const state = {
    projectId: demo,
    seq: 4,
    router: { activity: "idle" as const },
    counts: {
      runningTickets: 0,
      totalTickets: 0,
      pendingQuestions: 0,
      totalQuestions: 0,
      openTickets: 0,
    },
    tickets: [],
    questions: [],
  };
  const updatedState = {
    ...state,
    seq: 5,
    router: { activity: "running" as const },
  };
  const readiness = {
    ready: false,
    issues: [{ code: "missing_model", message: "No router", area: "router_model" as const }],
  };
  const requests: { url: string; headers: Headers }[] = [];
  const notFound = {
    code: "project_not_found",
    message: "Unknown",
    detail: "missing",
  };
  const client = createEeveeClient({
    baseUrl: "http://127.0.0.1:4173/",
    fetch: async (input, init) => {
      const url = String(input);
      requests.push({ url, headers: new Headers(init?.headers) });
      if (url.endsWith("/health")) return Response.json({ ok: true, engineVersion: "1" });
      if (url.endsWith("/ready")) return Response.json(readiness);
      if (url.endsWith(`/projects/${project(2)}`)) return Response.json(notFound, { status: 404 });
      if (url.endsWith(`/projects/${project(3)}`))
        return new Response("upstream broke", { status: 502 });
      if (url.endsWith(`/projects/${project(4)}`))
        return Response.json({ project: { id: "bad!" } });
      if (url.endsWith(`/projects/${demo}/state`)) return Response.json(state);
      return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
    },
  });
  const live = serveFrames(t, (url) => {
    if (url.includes(`/projects/${demo}/events`))
      return [
        frame("snapshot", { state }),
        frame("snapshot", { state: updatedState }),
        frame("removed", { projectId: demo }),
        frame("snapshot", { state }),
      ];
    if (url.includes(`/projects/${project(5)}/router/stream`))
      return [
        frame("snapshot", { view: { conversation: { id: 1 }, entries: [], docs: {} } }),
        frame("patch", { ops: [["s", ["__proto__", "polluted"], true]], retired: false }),
      ];
    if (url.includes(`/projects/${demo}/router/stream`)) {
      const genPath = ["docs", "pi.live", "generation"];
      const entry1 = {
        id: 1,
        conversationId: 1,
        kind: "pi.user",
        model: [{ role: "user", content: "hi" }],
      };
      const snapshot = {
        view: { conversation: { id: 1 }, entries: [entry1], docs: { "pi.live": {} } },
      };
      const msg = { role: "assistant", content: [{ type: "text", text: "Hel" }] };
      const entry2 = { id: 2, conversationId: 1, kind: "pi.assistant" };
      const patches = [
        { ops: [["s", genPath, { attempt: 1, message: msg }]], retired: false },
        { ops: [["a", [...genPath, "message", "content", 0, "text"], "lo"]], retired: false },
        {
          ops: [
            ["p", ["entries"], 1, 0, [entry2]],
            ["d", genPath],
          ],
          retired: false,
        },
      ];
      return [
        frame("snapshot", snapshot),
        frame("patch", patches[0]),
        frame("patch", patches[1]),
        frame("patch", patches[2]),
        frame("failed", { message: "temporary" }),
        frame("end", { reason: "ended" }),
      ];
    }
    assert.fail(url);
  });
  assert.equal((await client.health()).ok, true);
  assert.equal(requests.at(-1)?.headers.get("accept"), "application/json");
  assert.equal(requests.at(-1)?.headers.get("authorization"), null);
  assert.deepEqual(await client.ready(), readiness);
  await assert.rejects(
    client.getProject(project(2)),
    (e: unknown) =>
      e instanceof EeveeApiError &&
      e.status === 404 &&
      e.error.code === "project_not_found" &&
      e.error.detail === "missing",
  );
  await assert.rejects(
    client.getProject(project(3)),
    (e: unknown) =>
      e instanceof EeveeApiError &&
      e.status === 502 &&
      e.error.code === "http_error" &&
      e.error.detail === "upstream broke",
  );
  await assert.rejects(client.getProject(project(4)), SchemaValidationError);
  assert.deepEqual(await client.getProjectState(demo), state);
  const stateEvents: ProjectEventsStreamEvent[] = [];
  for await (const event of client.streamProjectEvents(demo)) stateEvents.push(event);
  assert.deepEqual(stateEvents, [
    { type: "snapshot", state },
    { type: "snapshot", state: updatedState },
    { type: "removed", projectId: demo },
  ]);
  const convEvents: ConversationStreamEvent[] = [];
  for await (const e of client.streamAgent(demo, { kind: "router" }, { from: 5 }))
    convEvents.push(e);
  assert.equal(new URL(live.opened.at(-1) ?? "").searchParams.get("from"), "5");
  assert.equal(convEvents.length, 6);
  if (convEvents[0]?.type === "snapshot") {
    assert.deepEqual(convEvents[0].view.docs["pi.live"], {});
    assert.equal(convEvents[0].view.entries.length, 1);
  }
  if (convEvents[2]?.type === "patch")
    assert.equal(partialTextOf(liveStateOf(convEvents[2].view)), "Hello");
  if (convEvents[3]?.type === "patch") {
    assert.equal(convEvents[3].view.entries.length, 2);
    assert.equal(partialTextOf(liveStateOf(convEvents[3].view)), "");
  }
  assert.deepEqual(convEvents[4], { type: "failed", message: "temporary" });
  assert.deepEqual(convEvents[5], { type: "end", reason: "ended" });
  await assert.rejects(async () => {
    for await (const _e of client.streamAgent(project(5), { kind: "router" })) {
    }
  }, /unsafe path segment|__proto__/);
  assert.equal(live.openCount(), 0);
});

test("model methods URL-encode slash model ids", async () => {
  const paths: string[] = [];
  const detail = {
    provider: {
      id: "custom",
      name: "Custom",
      configured: true,
      modelCount: 0,
      models: [],
      authMethods: { apiKey: true, apiKeyLogin: true, oauth: false },
    },
  };
  const client = createEeveeClient({
    baseUrl: "http://localhost:4173",
    fetch: async (input) => {
      const url = new URL(String(input));
      paths.push(url.pathname);
      if (url.pathname.endsWith("/builtin-match")) return Response.json({ candidates: [] });
      if (url.pathname.endsWith("/test"))
        return Response.json({
          ok: true,
          totalMs: 1,
          sawReasoning: false,
          sawToolCall: false,
          replyPreview: "OK",
        });
      return Response.json(detail);
    },
  });
  await client.updateProviderModel("custom", "vendor/model", { name: "Vendor Model" });
  await client.deleteProviderModel("custom", "vendor/model");
  await client.matchBuiltinModel("custom", "vendor/model");
  await client.testProviderModel("custom", "vendor/model");
  const enc = "/api/providers/custom/models/vendor%2Fmodel";
  assert.deepEqual(paths, [enc, enc, `${enc}/builtin-match`, `${enc}/test`]);
});

test("MCP and skills requests use the selected scope and encode server names", async () => {
  const paths: string[] = [];
  const client = createEeveeClient({
    baseUrl: "http://localhost",
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      paths.push(path);
      if (path.endsWith("/logs")) return Response.json({ server: "srv a", lines: [] });
      return Response.json({ skills: [], diagnostics: [], globalPolicy: {} });
    },
  });
  await client.mcp().getLogs("srv a");
  await client.mcp(demo).getLogs("srv a");
  await client.skills().list();
  await client.skills(demo).putPolicy({ policy: null });
  assert.deepEqual(paths, [
    "/api/mcp/servers/srv%20a/logs",
    `/api/projects/${demo}/mcp/servers/srv%20a/logs`,
    "/api/skills",
    `/api/projects/${demo}/skills/policy`,
  ]);
});

test("Worker notice parsers and task line matchers", () => {
  const reply = {
    ticketId: "t-17",
    status: "replied",
    workerId: "w-3",
    title: "Docs",
    body: "Ready",
    editedPaths: [],
  };
  const notices = [
    { type: "worker_replies", replies: [reply] },
    {
      type: "worker_replies",
      replies: [
        { ...reply, status: "stopped", closedBy: "user", answerEntryId: 9, workerTitle: "W" },
      ],
    },
    {
      type: "ticket_message",
      ticketId: "t-17",
      workerId: "w-3",
      body: "Question",
    },
    {
      type: "ticket_message",
      ticketId: "t-17",
      workerId: "w-3",
      body: "Question with a finished batch",
      replies: [reply, { ...reply, workerId: "w-4", ticketId: "t-18", body: "Other done" }],
    },
    {
      type: "question_answered",
      questionId: "q-1",
      ticketId: "t-17",
      questions: ["Proceed?"],
      answers: ["yes"],
    },
    {
      type: "ticket_update",
      ticketId: "t-17",
      body: "User closed Ticket t-17. Do not reopen it unless the user asks.",
    },
  ];
  for (const notice of notices) {
    ok(NoticeDataSchema, notice);
    assert.deepEqual(parseNoticeData(notice), notice);
  }
  ok(WorkerReplyNoticeDataSchema, reply);
  ok(TicketUpdateNoticeDataSchema, notices.at(-1));
  assert.equal(parseNoticeData({ type: "worker_replies", replies: [] }), undefined);
  assert.equal(
    parseNoticeData({
      type: "ticket_message",
      ticketId: "t-17",
      workerId: "w-3",
      body: "Question",
      replies: [],
    }),
    undefined,
  );
  for (const legacy of [
    { ...reply, blocked: true },
    { ...reply, specVersion: 2 },
    { ...reply, currentSpecVersion: 3 },
  ]) {
    assert.equal(parseNoticeData({ type: "worker_replies", replies: [legacy] }), undefined);
  }
  assert.equal(parseNoticeData({ type: "ticket_update", ticketId: "t-0", body: "bad" }), undefined);
  assert.equal(parseNoticeData({ type: "ticket_update", ticketId: "t-17" }), undefined);
  assert.equal(
    parseNoticeData({
      type: "question_answered",
      questionId: "q-1",
      questions: [],
      answers: [],
    }),
    undefined,
  );
  assert.equal(buildTaskLineMatcher("ERR")("Fatal error occurred"), true);
  assert.equal(buildTaskLineMatcher("ERR")("all good"), false);
  assert.throws(() => buildTaskLineMatcher(""), /must not be empty/);
  assert.throws(() => buildTaskLineMatcher("/[unclosed/"), /Invalid filter/);
});

test("DeltaOp, query bounds, validateTaskReadOptions, mcp-codec, provider-codec", () => {
  for (const op of [
    ["r", { a: [1, "x", null, true] }],
    ["s", ["docs", "pi.live", 0], { ok: true }],
    ["d", ["docs", "pi.live"]],
    ["a", ["docs", "text"], "hello"],
    ["t", ["docs", "text"], 3],
    ["p", [], 0, 1, [{ id: 1 }]],
    ["m", ["entries"], [1, 0]],
  ])
    ok(DeltaOpSchema, op);
  for (const op of [
    ["s", [], "root"],
    ["a", ["__proto__", "x"], "bad"],
    ["m", ["k"], [0, 0]],
  ])
    bad(DeltaOpSchema, op);
  bad(EntriesQuerySchema, { limit: 501 });
  bad(ReadTaskQuerySchema, { filter: "" });
  bad(ReadTaskQuerySchema, { contextLines: 6 });
  assert.equal(validateTaskReadOptions({}), undefined);
  assert.equal(
    validateTaskReadOptions({ filter: "/warn-\\d+/i", contextLines: 5 })?.("WARN-7"),
    true,
  );
  assert.throws(() => validateTaskReadOptions({ contextLines: 1 }), /requires filter/);
  assert.throws(() => validateTaskReadOptions({ filter: "ok", contextLines: 6 }), /Invalid/);
  assert.equal(isMcpOverrideEntry({ enabled: false }), true);
  assert.doesNotThrow(() => assertProviderBaseUrl("https://x.test/v1"));
  assert.throws(() => assertProviderBaseUrl(undefined), { code: "base_url_required" });
  assert.equal(providerBaseUrlPlaceholder("anthropic-messages"), "https://api.anthropic.com");
  assert.equal(
    modelCatalogUrl(new URL("https://a.com"), "anthropic-messages").toString(),
    "https://a.com/v1/models",
  );
  assert.deepEqual(describeProviderConnectionNote("https://x.test/v1/v1", "openai-completions"), {
    text: "https://x.test/v1/v1/models",
    warning: true,
  });
});

test("redaction classification, redacting, and non-destructive merge", () => {
  const braced = `${"$"}{API_KEY}`;
  for (const s of ["", "  ", REDACTED_SECRET, "$API_KEY", braced, "!op read op://v/k"])
    assert.equal(isSecretReference(s), true);
  assert.equal(isSecretReference("sk-live-secret-123"), false);
  const sensitive = "Authorization Cookie Set-Cookie X-API-Key api-key X-Goog-Api-Key auth";
  for (const s of sensitive.split(" ")) assert.equal(isSensitiveHeaderName(s), true, s);
  const sensitive2 = "proxy-authorization CF-AIG-Authorization X-Auth-Token X-Custom-Token";
  for (const s of sensitive2.split(" ")) assert.equal(isSensitiveHeaderName(s), true, s);
  const sensitive3 = "X_Secret_Header My-Passwd X-Password X-Credential-Id";
  for (const s of sensitive3.split(" ")) assert.equal(isSensitiveHeaderName(s), true, s);
  for (const s of "Content-Type Accept User-Agent X-Request-Id X-Author X-Keyboard".split(" "))
    assert.equal(isSensitiveHeaderName(s), false, s);
  assert.equal(redactSecretValue(undefined), undefined);
  assert.equal(redactSecretValue("sk-secret"), REDACTED_SECRET);
  assert.equal(redactSecretValue("$OPENAI_API_KEY"), "$OPENAI_API_KEY");
  assert.equal(redactSecretValue("!pass openai"), "!pass openai");
  assert.equal(redactSecretValue(""), "");
  assert.equal(redactSecretValue(REDACTED_SECRET), REDACTED_SECRET);
  const hdrs = {
    Authorization: "Bearer sk-live",
    "X-API-Key": "$PROVIDER_KEY",
    "Content-Type": "application/json",
  };
  assert.deepEqual(redactHeaders(hdrs), { ...hdrs, Authorization: REDACTED_SECRET });
  const envMap = { API_KEY: "literal-secret", REF: "$API_KEY", EMPTY: "" };
  assert.deepEqual(redactEnvMap(envMap), { ...envMap, API_KEY: REDACTED_SECRET });
  for (const [candidate, stored, expected] of [
    [REDACTED_SECRET, "stored-secret", "stored-secret"],
    [REDACTED_SECRET, undefined, undefined],
    [REDACTED_SECRET, REDACTED_SECRET, undefined],
    ["new-secret", "stored-secret", "new-secret"],
    ["$NEW_ENV", "stored-secret", "$NEW_ENV"],
    [undefined, "stored-secret", undefined],
    ["", "stored-secret", ""],
  ] as const)
    assert.equal(resolveRedactedSecret(candidate, stored), expected);
  assert.equal(mergeRedactedRecord(undefined, { A: "1" }), undefined);
  assert.deepEqual(mergeRedactedRecord({}, { A: "1" }), {});
  const recIn = { KEEP: REDACTED_SECRET, GONE: REDACTED_SECRET, UP: "fresh" };
  const recStored = { KEEP: "real-secret", UP: "old" };
  assert.deepEqual(mergeRedactedRecord(recIn, recStored), { KEEP: "real-secret", UP: "fresh" });
  assert.equal(mergeRedactedHeaders(undefined, { Authorization: "Bearer x" }), undefined);
  assert.deepEqual(mergeRedactedHeaders({}, { Authorization: "Bearer x" }), {});
  const hdrIn = {
    authorization: REDACTED_SECRET,
    "X-Api-Key": REDACTED_SECRET,
    "X-Custom": "plain",
  };
  const hdrStored = { Authorization: "Bearer secret-1", "x-api-key": "key-2" };
  assert.deepEqual(mergeRedactedHeaders(hdrIn, hdrStored), {
    authorization: "Bearer secret-1",
    "X-Api-Key": "key-2",
    "X-Custom": "plain",
  });
});

test("compaction starts and waits at independently capped fractions of the model window", () => {
  const budget = (contextWindow: number, maxTokens = 16_384) =>
    contextBudget({ contextWindow, maxTokens });
  assert.deepEqual(budget(128_000), { start: 102_400, wait: 108_800 });
  assert.deepEqual(budget(128_001), { start: 102_400, wait: 108_800 });
  assert.deepEqual(budget(450_000), { start: 350_000, wait: 382_500 });
  assert.deepEqual(budget(1_000_000), { start: 350_000, wait: 400_000 });
  assert.deepEqual(budget(32_768), { start: 22_938, wait: 24_576 });
  assert.deepEqual(budget(32_768, 1_024), { start: 26_010, wait: 27_648 });
  assert.deepEqual(budget(8_192), { start: 2_662, wait: 3_072 });
  assert.equal(contextBudget(undefined), undefined);
  for (const size of [0, 4_096, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(budget(size), undefined);
  }
});

test("estimateTokens, deepEqualJson, validateProviderBaseUrlCode", () => {
  assert.equal(estimateTokens("中文测试"), 4);
  for (const [a, b, expected] of [
    [1, 1, true],
    [Number.NaN, Number.NaN, true],
    [+0, -0, false],
    [null, {}, false],
    [[1, { a: "x", b: undefined }], [1, { a: "x" }], true],
    [{ a: 1, b: [2, 3] }, { b: [2, 3], a: 1 }, true],
    [{ a: 1 }, { a: 1, b: 2 }, false],
    [[1, 2], { 0: 1, 1: 2 }, false],
  ] as const)
    assert.equal(deepEqualJson(a, b), expected);
  assert.equal(validateProviderBaseUrlCode("https://api.example.com/v1"), undefined);
  for (const [sample, code] of [
    ["", "required"],
    ["   ", "required"],
    [" https://x.test", "whitespace"],
    ["relative/path", "absolute"],
    ["file:///tmp/x", "protocol"],
    ["https://u@x.test", "credentials"],
    ["https://x.test?a=1", "query_or_fragment"],
    ["https://api.example.com#hash", "query_or_fragment"],
  ] as const) {
    assert.equal(validateProviderBaseUrlCode(sample), code);
    assert.throws(() => assertProviderBaseUrl(sample), {
      code: code === "required" ? "base_url_required" : "base_url_invalid",
      message: PROVIDER_BASE_URL_ERRORS[code],
    });
  }
});

test("instructions are shared by both roles and scoped to a project", () => {
  const shared = { sharedInstructions: "Project rule" };
  const roleOnly = { routerInstructions: "Role rule" };
  ok(CreateProjectRequestSchema, { workspaces: ["."], ...shared });
  ok(UpdateProjectRequestSchema, shared);
  ok(UpdateProjectRequestSchema, { sharedInstructions: null });
  bad(CreateProjectRequestSchema, { workspaces: ["."], ...roleOnly });
  bad(UpdateProjectRequestSchema, roleOnly);
  for (const schema of [EngineSettingsSchema, EngineSettingsPatchSchema]) {
    bad(schema, shared);
    bad(schema, roleOnly);
  }
});

test("role context limits cannot be set or patched", () => {
  for (const schema of [EngineSettingsSchema, EngineSettingsPatchSchema]) {
    bad(schema, { routerContextTokens: 64_000 });
    bad(schema, { workerContextTokens: 64_000 });
  }
});

test("Worker presets accept model choices, not custom names, notes or descriptions", () => {
  const model = { provider: "custom", modelId: "main", thinkingLevel: "high" };
  const models = { router: model, workers: { Quick: model, Balanced: model, Precise: model } };
  ok(EngineSettingsSchema, { models });
  ok(EngineSettingsPatchSchema, { models: { workers: { Quick: null, Precise: model } } });
  ok(EngineSettingsPatchSchema, { models: { workers: null } });
  bad(EngineSettingsSchema, { models: { workers: { Quick: null } } });
  for (const schema of [EngineSettingsSchema, EngineSettingsPatchSchema]) {
    bad(schema, { models: { workers: { Custom: model } } });
    bad(schema, { models: { workers: { Balanced: { ...model, description: "My rules" } } } });
    bad(schema, { models: { workers: { notes: "My rules" } } });
  }
  const bundle = { version: 1, settings: { models }, mcpServers: {} };
  ok(ConfigBundleSchema, bundle);
  bad(ConfigBundleSchema, { ...bundle, modelProfiles: { profiles: [] } });
});

test("config backups and PATCH schemas reject malformed fields", () => {
  const bundle = {
    version: 1 as const,
    settings: {},
    mcpServers: {},
  };
  const modelsBackup = {
    ...bundle,
    settings: {
      models: {
        router: { provider: "custom", modelId: "main" },
      },
    },
  };
  assert.deepEqual(parseConfigBackup(modelsBackup), modelsBackup);
  ok(ModelSlotsSchema, { router: { provider: "custom", modelId: "main" } });
  bad(ModelSlotsSchema, { router: null });
  ok(ModelSlotsPatchSchema, { router: null });
  bad(ModelSlotsPatchSchema, { router: "custom/fast" });
  bad(ConfigBundleSchema, { ...bundle, modelsConfig: { providers: "no" } });
  bad(ConfigBundleSchema, { ...bundle, modelsConfig: { providers: { bad: { oauth: "x" } } } });
  bad(ConfigBundleSchema, {
    ...bundle,
    modelsConfig: { providers: { bad: { models: [{ id: "" }] } } },
  });
});

test("exportConfig includeSecrets/AbortSignal and deleteProvider affectedRoles", async () => {
  const bundle = {
    version: 1 as const,
    settings: {},
    mcpServers: {},
  };
  const affectedRoles = [
    {
      role: "router" as const,
      target: "settings.models.router",
      provider: "custom",
      modelId: "m1",
      impact: "missing" as const,
    },
  ];
  const calls: { method: string; url: string; signal?: AbortSignal | null }[] = [];
  const client = createEeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url, signal: init?.signal });
      if (url.includes("/api/config/export")) return Response.json(bundle);
      if (method === "DELETE" && url.endsWith("/api/providers/custom"))
        return Response.json({ ok: true, affectedRoles });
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
  assert.equal(calls.at(-1)?.signal, ac1.signal);
  assert.deepEqual(await client.exportConfig({ includeSecrets: true }, ac2.signal), bundle);
  assert.equal(calls.at(-1)?.signal, ac2.signal);
  assert.deepEqual(await client.deleteProvider("custom"), { ok: true, affectedRoles });
});

test("project images use safe workspace references and attachment MIME or filename", () => {
  for (const src of ["eevee:file/docs/a%20b.png?workspace=ws-a", "./docs/header.JPG"])
    assert.ok(isProjectImage(src), src);
  for (const src of [
    "https://example.com/a.jpg",
    "//example.com/b.png",
    "data:image/png;base64,eA==",
    "/api/test.png",
    "eevee:file/%2E%2E/secret.png",
    "C:/secret.png",
    "notes.txt",
  ])
    assert.equal(isProjectImage(src), false, src);
  const file = { kind: "workspace", workspace: "ws-a", path: "no-extension" } as const;
  assert.ok(isImageAttachment({ ...file, mimeType: "IMAGE/AVIF" }));
  assert.ok(isImageAttachment({ ...file, path: "photo.webp" }));
  assert.equal(isImageAttachment(file), false);
});

test("Tree rows can carry a complete readable message independently of its search preview", () => {
  const row = { entryId: 1, source: "assistant", at: 42, preview: "Short", marks: [] };
  const page = { conversationId: 1, older: false, newer: false };
  ok(TreePageSchema, { ...page, rows: [{ ...row, text: "**Long**\n".repeat(1000) }] });
  ok(TreePageSchema, { ...page, rows: [row] });
  for (const mode of ["messages", "images"]) ok(TreeQuerySchema, { mode, around: 1 });
  ok(TreePageSchema, {
    ...page,
    rows: [
      {
        ...row,
        turnEntryId: 1,
        promptPreview: "What?",
        hasMoreText: true,
        files: [{ kind: "workspace", workspace: "ws-a", path: "a.jpg" }],
        imageRefs: [{ src: "eevee:file/b.png", alt: "b" }],
      },
    ],
  });
  bad(TreePageSchema, { ...page, rows: [{ ...row, turnEntryId: 0 }] });
  bad(TreePageSchema, { ...page, rows: [{ ...row, text: 123 }] });
});

test("Tree filters and Mark requests enforce bounds and keep authors server-owned", () => {
  for (const date of ["2024", "2024-02", "2024-02-29"]) ok(TreeQuerySchema, { date, limit: 100 });
  for (const query of [
    { date: "2024-2" },
    { date: "2024-13" },
    { mode: "other" },
    { mode: "user" },
    { mode: "marked" },
    { source: "reply" },
    { marked: "true" },
    { query: "x".repeat(257) },
    { before: 0 },
    { after: 1.5 },
    { around: Number.MAX_SAFE_INTEGER + 1 },
    { limit: 0 },
    { limit: 101 },
  ])
    bad(TreeQuerySchema, query);
  ok(RouterMessageLookupSchema, { entryIds: Array(100).fill(1) });
  for (const entryIds of [[], [0], [Number.MAX_SAFE_INTEGER + 1], [1.2], Array(101).fill(1)])
    bad(RouterMessageLookupSchema, { entryIds });
  ok(MarkRequestSchema, { entryId: 1, remove: true });
  ok(MarkRequestSchema, { entryId: 1, expected: null });
  ok(MarkRequestSchema, { entryId: 1, remove: true, expected: { text: "note", references: [3] } });
  ok(MarkRequestSchema, { entryId: Number.MAX_SAFE_INTEGER, text: "x".repeat(MARK_TEXT_LIMIT) });
  for (const fields of [
    { author: "router" },
    { expected: { text: "missing references" } },
    { expected: { text: "", references: [0] } },
    { expected: { author: "router", text: "", references: [] } },
    { entryId: 0 },
    { text: "x".repeat(MARK_TEXT_LIMIT + 1) },
    { references: [Number.MAX_SAFE_INTEGER + 1] },
    { references: Array(MARK_REFERENCE_LIMIT + 1).fill(2) },
  ])
    bad(MarkRequestSchema, { entryId: 1, ...fields });
});

test("Router client fetches Tree pages and patches a message Mark", async () => {
  const { signal } = new AbortController();
  const mark = { entryId: 5, text: "Follow up", references: [2], expected: null };
  const page = {
    conversationId: 1,
    older: true,
    newer: false,
    rows: [
      {
        entryId: 5,
        at: 10,
        source: "assistant",
        preview: "Draft",
        marks: [{ author: "user", text: mark.text, references: mark.references }],
      },
    ],
  };
  const base = `http://localhost${API_PREFIX}/projects/${demo}/router`;
  const client = createEeveeClient({
    baseUrl: "http://localhost",
    fetch: async (input, init) => {
      assert.equal(init?.signal, signal);
      if (init?.method === "PATCH") {
        assert.equal(String(input), `${base}/mark`);
        assert.deepEqual(JSON.parse(String(init.body)), mark);
        return Response.json({ ok: true, marks: page.rows[0]?.marks });
      }
      if (init?.method === "POST") {
        assert.equal(String(input), `${base}/messages/lookup`);
        assert.deepEqual(JSON.parse(String(init.body)), { entryIds: [5, 7] });
        return Response.json({ rows: page.rows });
      }
      assert.equal(init?.method, "GET");
      if (String(input).includes("/calendar")) {
        assert.equal(String(input), `${base}/calendar?month=2024-02&source=assistant&marked=true`);
        return Response.json({ conversationId: 1, days: [] });
      }
      assert.equal(String(input), `${base}/tree?marked=true&query=a%26b&around=5`);
      return Response.json(page);
    },
  });
  assert.deepEqual(await client.markRouterMessage(demo, mark, signal), {
    ok: true,
    marks: page.rows[0]?.marks,
  });
  assert.deepEqual(await client.lookupRouterMessages(demo, { entryIds: [5, 7] }, signal), {
    rows: page.rows,
  });
  assert.deepEqual(
    await client.getRouterCalendar(
      demo,
      { month: "2024-02", source: "assistant", marked: true },
      signal,
    ),
    { conversationId: 1, days: [] },
  );
  assert.deepEqual(
    await client.getRouterTree(demo, { marked: true, query: "a&b", around: 5 }, signal),
    page,
  );
});
