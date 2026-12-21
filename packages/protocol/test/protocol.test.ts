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
  buildTaskLineMatcher,
  ConfigBundleSchema,
  DeltaOpSchema,
  deepEqualJson,
  describeProviderConnectionNote,
  EeveeEventSchema,
  EntriesQuerySchema,
  effectiveContextTokens,
  estimateTokens,
  extractContentText,
  extractContentThinking,
  extractContentToolCalls,
  isAnnotation,
  isMcpOverrideEntry,
  isSecretReference,
  isSensitiveHeaderName,
  McpServerRolesPatchSchema,
  ModelSlotsOverrideSchema,
  ModelSlotsPatchSchema,
  mergeRedactedHeaders,
  mergeRedactedRecord,
  modelCatalogUrl,
  NoteId,
  PatchMcpServerRequestSchema,
  PatchSkillsPolicyRequestSchema,
  PROTOCOL_VERSION,
  PROVIDER_BASE_URL_ERRORS,
  ProjectId,
  parseAgentDocPayload,
  parseConfigBackup,
  parseConversationView,
  parseLiveDocPayload,
  parseNoticeData,
  parseSseStream,
  parseSubmissionQueuePayload,
  providerBaseUrlPlaceholder,
  QuestionId,
  REDACTED_SECRET,
  ReadTaskQuerySchema,
  redactEnvMap,
  redactHeaders,
  redactSecretValue,
  resolveRedactedSecret,
  SchemaValidationError,
  TicketId,
  validateProviderBaseUrl,
  validateProviderBaseUrlCode,
  validateTaskReadOptions,
} from "../src/index.ts";

const ok = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), true);
const bad = (schema: Schema, value: unknown) => assert.equal(compile(schema).check(value), false);
const frame = (event: string, data: unknown, id?: string) =>
  `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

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

test("parseConversationView and content helpers extract live, queued, agent, and usage", () => {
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
  const emptyView = parseConversationView(undefined);
  assert.equal(emptyView.live.busy, false);
  assert.deepEqual(emptyView.queuedInputs, []);
  assert.deepEqual(emptyView.agent, {});
  const tool = { callId: "tc1", name: "bash", status: "running" };
  const nested = {
    callId: "tc1/c1",
    parentCallId: "tc1",
    parentTaskId: 10,
    taskId: 11,
    name: "read",
    status: "done",
    summary: { isError: false, durationMs: 42 },
  };
  const metric = (input: number, output: number, total: number, cost: number) => ({
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: total,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
  });
  const gen = {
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
  };
  const parsed = parseConversationView({
    conversation: { id: 1 },
    entries: [],
    docs: {
      "pi.live": {
        run: { taskId: 7, turns: 3 },
        generation: gen,
        tools: [tool],
        nestedTools: [nested],
        compactions: [{ id: 1 }],
        runFailure: { reason: "model_error", detail: "503" },
      },
      "pi.inbox": {
        items: [
          { id: 1, mode: "steer", content: "focus on tests" },
          { id: 2, mode: "followUp", content: "handoff", entry: { kind: "eevee.notice" } },
          { id: 3, mode: "write", entry: { kind: "pi.reset" } },
        ],
      },
      "pi.agent": {
        model: { provider: "anthropic", modelId: "m1" },
        thinkingLevel: "high",
        cwd: "/repo",
      },
      "pi.usage": {
        models: { "anthropic/claude-opus-4-6": metric(100, 50, 180, 0.25) },
        tools: { search: metric(10, 5, 15, 0.125) },
      },
    },
  });
  assert.equal(parsed.live.busy, true);
  assert.equal(parsed.live.turns, 3);
  assert.equal(parsed.live.attempt, 2);
  assert.equal(parsed.live.partialText, "Working on it");
  assert.equal(parsed.live.partialThinking, "Checking files");
  assert.deepEqual(parsed.live.partialToolCalls, [
    { id: "tc1", name: "bash", arguments: { command: "npm test" } },
  ]);
  assert.deepEqual(parsed.live.activeTools, [tool]);
  assert.deepEqual(parsed.live.nestedTools, [nested]);
  assert.equal(parsed.live.compacting, true);
  assert.equal(parsed.live.retryError, "rate limit");
  assert.equal(parsed.live.retryAt, 500);
  assert.equal(parsed.live.deferredPollAt, 600);
  assert.deepEqual(parsed.live.runFailure, { reason: "model_error", detail: "503" });
  assert.deepEqual(parsed.queuedInputs, [
    { id: 1, mode: "steer", text: "focus on tests" },
    { id: 2, mode: "followUp", text: "handoff", entryKind: "eevee.notice" },
  ]);
  assert.deepEqual(parsed.agent, {
    model: { provider: "anthropic", modelId: "m1", thinkingLevel: "high" },
    modelLabel: "anthropic/m1",
    thinkingLevel: "high",
    cwd: "/repo",
  });
  assert.deepEqual(parsed.usage, {
    input: 110,
    output: 55,
    cacheRead: 0,
    cacheWrite: 0,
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

test("streaming text keeps the same agent and queue while exposing the model budget", () => {
  const agent = {
    model: { provider: "demo", modelId: "writer" },
    compaction: { reserveTokens: 20_000, enabled: true },
  };
  const inbox = { items: [{ id: 1, mode: "steer", content: "hello" }] };
  const view = (text: string) =>
    parseConversationView({
      conversation: { id: 1 },
      entries: [],
      docs: {
        "pi.agent": agent,
        "pi.inbox": inbox,
        "pi.live": { generation: { message: { role: "assistant", content: text } } },
      },
    });
  const before = view("A");
  const after = view("AB");
  assert.equal(after.live.partialText, "AB");
  assert.equal(after.queuedInputs, before.queuedInputs);
  assert.equal(after.agent, before.agent);
  assert.deepEqual(after.agent.compaction, agent.compaction);
});

test("parseSseStream handles chunk splits, CRLF/LF/CR, multi-line data, id, comments", async () => {
  const encoder = new TextEncoder();
  const streamOf = (chunks: readonly string[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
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
  const events = [];
  for await (const event of parseSseStream(streamOf(chunks))) events.push(event);
  assert.deepEqual(events, [
    { event: "snapshot", data: '{"a":1}\nline2', id: "1" },
    { event: "message", data: "first\n second", id: "1" },
  ]);
  let cancelled = false;
  const ac = new AbortController();
  const blocking = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("event: one\ndata: ok\n\n"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const seen: string[] = [];
  for await (const event of parseSseStream(blocking, ac.signal)) {
    seen.push(event.data);
    ac.abort();
  }
  assert.deepEqual(seen, ["ok"]);
  assert.equal(cancelled, true);
});

test("EeveeClient maps ApiError and streams project events and router deltas", async () => {
  const state = {
    projectId: demo,
    seq: 4,
    router: { activity: "idle" as const },
    counts: {
      runningTickets: 0,
      totalTickets: 0,
      pendingQuestions: 0,
      totalQuestions: 0,
      failedTickets: 0,
    },
    notesRevision: 1,
    tickets: [],
    questions: [],
  };
  const change = {
    previousSeq: 4,
    seq: 5,
    tickets: [],
    removedTicketIds: [],
    notesRevision: 2,
    questions: [],
    timelines: [],
    results: [],
    routerTasks: false,
    router: { activity: "running" },
  };
  const readiness = {
    ready: false,
    issues: [{ code: "missing_model", message: "No router", area: "router_model" as const }],
  };
  const requests: { url: string; headers: Headers }[] = [];
  const notFound = {
    code: "project_not_found",
    message: "Unknown",
    retryable: false,
    detail: "missing",
  };
  const client = createEeveeClient({
    baseUrl: "http://127.0.0.1:4173/",
    fetch: async (input, init) => {
      const url = String(input);
      requests.push({ url, headers: new Headers(init?.headers) });
      if (url.endsWith("/health"))
        return Response.json({ ok: true, protocolVersion: PROTOCOL_VERSION, engineVersion: "1" });
      if (url.endsWith("/ready")) return Response.json(readiness);
      if (url.endsWith(`/projects/${project(2)}`)) return Response.json(notFound, { status: 404 });
      if (url.endsWith(`/projects/${project(3)}`))
        return new Response("upstream broke", { status: 502 });
      if (url.endsWith(`/projects/${project(4)}`))
        return Response.json({ project: { id: "bad!" } });
      if (url.endsWith(`/projects/${demo}/state`)) return Response.json(state);
      if (url.includes(`/projects/${demo}/events`))
        return sseResponse([
          frame("snapshot", { seq: 4, state }, "4"),
          frame("change", change, "5"),
          frame("removed", { projectId: demo }),
          frame("change", change, "6"),
        ]);
      if (url.includes(`/projects/${project(5)}/router/stream`))
        return sseResponse([
          frame("snapshot", { view: { conversation: { id: 1 }, entries: [], docs: {} } }),
          frame("patch", { ops: [["s", ["__proto__", "polluted"], true]], retired: false }),
        ]);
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
        return sseResponse([
          frame("snapshot", snapshot, "1"),
          frame("patch", patches[0]),
          frame("patch", patches[1]),
          frame("patch", patches[2], "2"),
          frame("failed", { message: "temporary" }),
          frame("end", { reason: "ended" }),
        ]);
      }
      return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
    },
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
  assert.equal(new URL(requests.at(-1)?.url ?? "").searchParams.get("after"), null);
  assert.deepEqual(stateEvents, [
    { type: "snapshot", seq: 4, state },
    { type: "change", change },
    { type: "removed", projectId: demo },
  ]);
  const convEvents: ConversationStreamEvent[] = [];
  for await (const e of client.streamRouter(demo, { lastEventId: "4" })) convEvents.push(e);
  assert.equal(requests.at(-1)?.headers.get("last-event-id"), "4");
  assert.equal(convEvents.length, 6);
  if (convEvents[0]?.type === "snapshot") {
    assert.equal(convEvents[0].eventId, "1");
    assert.deepEqual(convEvents[0].view.docs["pi.live"], {});
    assert.equal(convEvents[0].view.entries.length, 1);
  }
  if (convEvents[2]?.type === "patch")
    assert.equal(parseConversationView(convEvents[2].view).live.partialText, "Hello");
  if (convEvents[3]?.type === "patch") {
    assert.equal(convEvents[3].eventId, "2");
    assert.equal(convEvents[3].view.entries.length, 2);
    assert.equal(parseConversationView(convEvents[3].view).live.partialText, "");
  }
  assert.deepEqual(convEvents[4], { type: "failed", message: "temporary" });
  assert.deepEqual(convEvents[5], { type: "end", reason: "ended" });
  await assert.rejects(async () => {
    for await (const _e of client.streamRouter(project(5))) {
    }
  }, /unsafe path segment|__proto__/);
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
  const enc = "/api/v2/providers/custom/models/vendor%2Fmodel";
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
    "/api/v2/mcp/servers/srv%20a/logs",
    `/api/v2/projects/${demo}/mcp/servers/srv%20a/logs`,
    "/api/v2/skills",
    `/api/v2/projects/${demo}/skills/policy`,
  ]);
});

test("doc and Worker notice parsers and task line matchers", () => {
  assert.ok(parseLiveDocPayload({ run: { turns: 1 } }));
  assert.equal(parseLiveDocPayload(undefined), undefined);
  assert.ok(parseSubmissionQueuePayload({ items: [{ id: 1, mode: "steer", content: "x" }] }));
  assert.equal(parseSubmissionQueuePayload({ items: [{ id: "bad" }] }), undefined);
  assert.ok(parseAgentDocPayload({ maxTurns: 1, cwd: "/ws" }));
  assert.equal(parseAgentDocPayload({ maxTurns: 0 }), undefined);
  const notices = [
    {
      type: "ticket_reports",
      reports: [
        {
          dispatchNo: 1,
          ticketId: "t-17",
          status: "review",
          workerId: "w-3",
          title: "Docs",
          body: "Ready",
          editedPaths: [],
        },
      ],
    },
    {
      type: "ticket_message",
      ticketId: "t-17",
      workerId: "w-3",
      dispatchNo: 1,
      body: "Question",
    },
    {
      type: "question_answered",
      questionId: "q-1",
      ticketId: "t-17",
      questions: ["Proceed?"],
      answers: ["yes"],
    },
  ];
  for (const notice of notices) {
    assert.deepEqual(parseNoticeData(notice), notice);
  }
  assert.equal(parseNoticeData({ type: "ticket_reports", reports: [] }), undefined);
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
  assert.equal(validateProviderBaseUrl("https://x.test/v1"), undefined);
  assert.equal(validateProviderBaseUrl("file:///tmp/x"), "Base URL must use http or https");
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

test("context-budget, deepEqualJson, validateProviderBaseUrlCode", () => {
  assert.equal(effectiveContextTokens(1_000_000, 400_000), 400_000);
  assert.equal(effectiveContextTokens(200_000, 400_000), 170_000);
  assert.equal(effectiveContextTokens(undefined, 400_000), 400_000);
  assert.equal(effectiveContextTokens(32_768, 400_000), 27_853);
  assert.equal(effectiveContextTokens(8_192, 400_000), 6_963);
  assert.equal(effectiveContextTokens(32_768, 10_000), 10_000);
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
    assert.equal(validateProviderBaseUrl(sample), PROVIDER_BASE_URL_ERRORS[code]);
  }
});

test("config backups and PATCH schemas reject malformed fields", () => {
  const bundle = {
    version: 1 as const,
    settings: {},
    modelProfiles: { profiles: [] },
    mcpServers: {},
  };
  const modelsBackup = {
    ...bundle,
    settings: {
      models: {
        router: { provider: "custom", modelId: "main" },
        worker: { provider: "custom", modelId: "fast" },
      },
    },
  };
  assert.deepEqual(parseConfigBackup(modelsBackup), modelsBackup);
  ok(ModelSlotsOverrideSchema, { router: { provider: "custom", modelId: "main" } });
  bad(ModelSlotsOverrideSchema, { router: null });
  ok(ModelSlotsPatchSchema, { router: null, worker: { provider: "custom", modelId: "fast" } });
  bad(ModelSlotsPatchSchema, { worker: "custom/fast" });
  bad(ConfigBundleSchema, { ...bundle, modelsConfig: { providers: "no" } });
  bad(ConfigBundleSchema, { ...bundle, modelsConfig: { providers: { bad: { oauth: "x" } } } });
  bad(ConfigBundleSchema, {
    ...bundle,
    modelsConfig: { providers: { bad: { models: [{ id: "" }] } } },
  });
  ok(McpServerRolesPatchSchema, { router: true, worker: null });
  bad(McpServerRolesPatchSchema, { router: "yes" });
  ok(PatchMcpServerRequestSchema, { url: "https://mcp.example.com", timeout: null });
  for (const v of [{ enabled: null }, { timeout: 0 }, { command: "" }, { type: "sse" }])
    bad(PatchMcpServerRequestSchema, v);
  bad(PatchSkillsPolicyRequestSchema, { entries: { commit: "invalid" } });
});

test("exportConfig includeSecrets/AbortSignal and deleteProvider affectedRoles", async () => {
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
      message: "deleted provider",
    },
  ];
  const calls: { method: string; url: string; signal?: AbortSignal | null }[] = [];
  const client = createEeveeClient({
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url, signal: init?.signal });
      if (url.includes("/api/v2/config/export")) return Response.json(bundle);
      if (method === "DELETE" && url.endsWith("/api/v2/providers/custom"))
        return Response.json({ ok: true, affectedRoles });
      return Response.json({ code: "not_found", message: "Not found" }, { status: 404 });
    },
  });
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  assert.deepEqual(await client.exportConfig(), bundle);
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4173/api/v2/config/export");
  assert.deepEqual(await client.exportConfig({ includeSecrets: false }), bundle);
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4173/api/v2/config/export");
  assert.deepEqual(await client.exportConfig({ includeSecrets: true }), bundle);
  assert.equal(calls.at(-1)?.url, "http://127.0.0.1:4173/api/v2/config/export?includeSecrets=true");
  assert.deepEqual(await client.exportConfig(ac1.signal), bundle);
  assert.equal(calls.at(-1)?.signal, ac1.signal);
  assert.deepEqual(await client.exportConfig({ includeSecrets: true }, ac2.signal), bundle);
  assert.equal(calls.at(-1)?.signal, ac2.signal);
  assert.deepEqual(await client.deleteProvider("custom"), { ok: true, affectedRoles });
});

test("note anchors and ticket mentions identify only a note", () => {
  const id = NoteId.from(27);
  const source = { kind: "note", id };
  const valid = (source: unknown) => isAnnotation({ source, excerpt: "quoted" });
  assert.ok(valid(source));
  for (const extra of [
    { id: "n-0" },
    { id: "t-1" },
    { title: "title" },
    { date: "2025-01-01" },
    { kind: "today", nodeId: id, date: "2025-01-01" },
  ]) {
    assert.equal(valid({ ...source, ...extra }), false);
  }
  const event = {
    type: "ticket.mentioned",
    seq: 1,
    v: 1,
    at: 0,
    ticketId: TicketId.from(1),
    data: { noteId: id },
  };
  ok(EeveeEventSchema, event);
  bad(EeveeEventSchema, { ...event, data: { noteId: id, date: "2025-01-01" } });
  bad(EeveeEventSchema, { ...event, data: { noteId: "n-01" } });
});

test("notes client distinguishes root and day outlines and sends a multiline edit intact", async () => {
  const id = NoteId.from(27);
  const date = "2026-02-18";
  const note = { id, in: null, text: "# Title\n- list item" };
  const { signal } = new AbortController();
  const base = `http://localhost${API_PREFIX}/projects/${demo}/notes`;
  const client = createEeveeClient({
    baseUrl: "http://localhost",
    fetch: async (input, init) => {
      assert.equal(init?.signal, signal);
      if (init?.method === "PATCH") {
        assert.equal(String(input), base);
        assert.deepEqual(JSON.parse(String(init.body)), { ...note, after: null });
        return Response.json({ id, revision: 2 });
      }
      assert.equal(init?.method, "GET");
      switch (String(input)) {
        case `${base}/dates`:
          return Response.json({ dates: [date], revision: 1 });
        case base:
          return Response.json({ root: null, notes: [note], revision: 1 });
        case `${base}?date=${date}`:
          return Response.json({ root: date, notes: [], revision: 1 });
        case `${base}/${id}`:
          return Response.json({ root: null, note, revision: 1 });
        case `${base}/${id}/backlinks`:
          return Response.json({ notes: [], messages: [] });
        case `${base}/search?query=a%26b&todo=done&cursor=0`:
          return Response.json({ matches: [], revision: 1, next: 2 });
        default:
          throw new Error(String(input));
      }
    },
  });
  assert.deepEqual((await client.listNoteDates(demo, signal)).dates, [date]);
  assert.deepEqual((await client.getNotes(demo, null, signal)).notes, [note]);
  assert.equal((await client.getNotes(demo, date, signal)).root, date);
  assert.deepEqual((await client.getNote(demo, id, signal)).note, note);
  assert.deepEqual(await client.getNoteBacklinks(demo, id, signal), { notes: [], messages: [] });
  assert.equal(
    (await client.searchNotes(demo, { query: "a&b", todo: "done", cursor: 0, signal })).next,
    2,
  );
  assert.deepEqual(await client.editNote(demo, { ...note, after: null }, signal), {
    id,
    revision: 2,
  });
});
