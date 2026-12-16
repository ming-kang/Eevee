import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import {
  type ConversationStreamEvent,
  createEeveeClient,
  EeveeApiError,
  EeveeClient,
  type ProjectEventsStreamEvent,
} from "../src/client.ts";
import {
  AffectedModelReferenceSchema,
  AffectedModelRoleSchema,
  ApiErrorSchema,
  buildTaskLineMatcher,
  ConfigBundleSchema,
  DEFAULT_DISABLED_TOOLS,
  DEFAULT_MCP_EXPOSURE,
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
  HealthResponseSchema,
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
  MCP_SERVER_NAME_RE,
  McpHttpServerConfigSchema,
  McpServerConfigSchema,
  McpServerRolesPatchSchema,
  McpServerStatusSchema,
  McpStdioServerConfigSchema,
  mcpConnectionFieldsMatch,
  mergeRedactedHeaders,
  mergeRedactedRecord,
  modelCatalogUrl,
  NoticeDataSchema,
  normalizeMcpExposure,
  PatchMcpServerRequestSchema,
  PatchSkillsPolicyRequestSchema,
  PROTOCOL_VERSION,
  PROVIDER_BASE_URL_ERRORS,
  ProjectDiagnosticSchema,
  ProjectIdSchema,
  ProjectUsageResponseSchema,
  PutGlobalMcpConfigRequestSchema,
  parseAgentDocPayload,
  parseAskUserToolDetails,
  parseConfigBackup,
  parseConversationView,
  parseGrepToolDetails,
  parseLiveDocPayload,
  parseNoticeData,
  parseShellToolDetails,
  parseSseStream,
  parseSubmissionQueuePayload,
  parseTaskNotificationData,
  parseToolResultDiagnostics,
  providerBaseUrlPlaceholder,
  REDACTED_SECRET,
  ReadinessAreaSchema,
  ReadinessReportSchema,
  ReadTaskQuerySchema,
  RouterActivitySchema,
  redactEnvMap,
  redactHeaders,
  redactSecretValue,
  resolveRedactedSecret,
  SchemaValidationError,
  TASK_FILTER_MAX_CONTEXT_LINES,
  TicketIdSchema,
  TicketStatusSchema,
  TOGGLEABLE_TOOLS,
  ToolResultEntryDataSchema,
  ToolsSettingsSchema,
  UpsertGlobalMcpServerRequestSchema,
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

function makeSampleInboxItem(id = "inb-1", status: "pending" | "dismissed" = "pending") {
  return {
    id,
    kind: "question" as const,
    status,
    payload: {
      kind: "question" as const,
      items: [{ question: "Which?", options: [{ label: "a" }], recommended: "a" }],
    },
    createdAt: 12,
    updatedAt: 12,
  };
}

test("schemas reject invalid ids, enums, and removed fields", () => {
  ok(ProjectIdSchema, "demo-1.a_b");
  bad(ProjectIdSchema, "-bad");
  bad(ProjectIdSchema, "a".repeat(65));
  ok(TicketIdSchema, "tk-0a1b2c3d");
  bad(TicketIdSchema, "worker-3");
  ok(InboxIdSchema, "inb-42");
  bad(InboxIdSchema, "inb-0");
  bad(InboxIdSchema, "q1");
  for (const s of "draft running stopping review blocked stopped failed done".split(" "))
    ok(TicketStatusSchema, s);
  bad(TicketStatusSchema, "finished");
  for (const s of "question review failure".split(" ")) ok(InboxKindSchema, s);
  bad(InboxKindSchema, "notice");
  for (const s of "pending answered dismissed".split(" ")) ok(InboxStatusSchema, s);
  bad(InboxStatusSchema, "expired");
  for (const s of "idle running failed".split(" ")) ok(RouterActivitySchema, s);
  bad(RouterActivitySchema, "queued");
  for (const s of "workspace router_model worker_model auth engine".split(" "))
    ok(ReadinessAreaSchema, s);
  bad(ReadinessAreaSchema, "network");
  ok(McpServerStatusSchema, "connected");
  bad(McpServerStatusSchema, "bogus");
  ok(ApiErrorSchema, { code: "not_ready", message: "No router" });
  bad(ApiErrorSchema, { code: "", message: "Nope" });
  bad(ApiErrorSchema, { code: "x", message: "Nope", retryable: "yes" });
  const issue = { code: "missing_router_model", message: "Configure", area: "router_model" };
  ok(ReadinessReportSchema, { ready: false, issues: [issue] });
  bad(ReadinessReportSchema, { ready: "yes", issues: [] });
  const health = { ok: true, protocolVersion: PROTOCOL_VERSION, engineVersion: "1" };
  ok(HealthResponseSchema, health);
  bad(HealthResponseSchema, { ...health, ok: false });
  bad(ToolsSettingsSchema, { worker: { bash: "yes" } });
  bad(EngineSettingsSchema, { promptTemplates: [{ name: "a", content: "b" }] });
  bad(EngineSettingsPatchSchema, { promptTemplates: null });
  bad(EngineSettingsSchema, { workerKeepRecentRatio: 0.1 });
  bad(EngineSettingsPatchSchema, { workerKeepRecentRatio: 0.1 });
  bad(EngineSettingsPatchSchema, { workerKeepRecentRatio: null });
  const dreamer = { provider: "custom", modelId: "dream" };
  ok(EngineSettingsSchema, { models: { dreamer } });
  ok(EngineSettingsPatchSchema, { models: { dreamer: null } });
  const diag = { id: "demo", title: "Demo", state: "active", pendingInbox: 1 };
  bad(ProjectDiagnosticSchema, { ...diag, activeWorkers: 1 });
  assert.equal(
    TOGGLEABLE_TOOLS.join(" "),
    "read write edit bash powershell codemode tasks ls find grep",
  );
  assert.deepEqual(DEFAULT_DISABLED_TOOLS, ["powershell", "ls", "find", "grep"]);
  for (const s of "router worker dreamer profile".split(" ")) ok(AffectedModelRoleSchema, s);
  bad(AffectedModelRoleSchema, "unknown");
  const affected = { role: "worker", target: "t", provider: "p", modelId: "m", message: "x" };
  ok(AffectedModelReferenceSchema, affected);
  bad(AffectedModelReferenceSchema, { ...affected, message: "" });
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
    projectId: "demo",
    seq: 4,
    router: { activity: "idle" as const },
    today: [],
    tickets: [],
    inbox: [],
  };
  const evBase = { seq: 5, v: 1, at: 2, ticketId: "tk-0a1b2c3d", run: 1, conversationId: 1 };
  const ev = { ...evBase, type: "progress.set" as const, data: { text: "Halfway" } };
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
  const client = new EeveeClient({
    baseUrl: "http://127.0.0.1:4173/",
    fetch: async (input, init) => {
      const url = String(input);
      requests.push({ url, headers: new Headers(init?.headers) });
      if (url.endsWith("/health"))
        return Response.json({ ok: true, protocolVersion: PROTOCOL_VERSION, engineVersion: "1" });
      if (url.endsWith("/ready")) return Response.json(readiness);
      if (url.endsWith("/projects/missing")) return Response.json(notFound, { status: 404 });
      if (url.endsWith("/projects/plain-500"))
        return new Response("upstream broke", { status: 502 });
      if (url.endsWith("/projects/invalid-payload"))
        return Response.json({ project: { id: "bad!" } });
      if (url.endsWith("/projects/demo/state")) return Response.json(state);
      if (url.includes("/projects/demo/events"))
        return sseResponse([
          frame("snapshot", { seq: 4, state }, "4"),
          frame("event", ev, "5"),
          frame("live", { router: { activity: "running" } }),
          frame("removed", { projectId: "demo" }),
          frame("event", ev, "6"),
        ]);
      if (url.includes("/projects/unsafe/router/stream"))
        return sseResponse([
          frame("snapshot", { view: { conversation: { id: 1 }, entries: [], docs: {} } }),
          frame("patch", { ops: [["s", ["__proto__", "polluted"], true]], retired: false }),
        ]);
      if (url.includes("/projects/demo/router/stream")) {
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
    client.getProject("missing"),
    (e: unknown) =>
      e instanceof EeveeApiError &&
      e.status === 404 &&
      e.error.code === "project_not_found" &&
      e.error.detail === "missing",
  );
  await assert.rejects(
    client.getProject("plain-500"),
    (e: unknown) =>
      e instanceof EeveeApiError &&
      e.status === 502 &&
      e.error.code === "http_error" &&
      e.error.detail === "upstream broke",
  );
  await assert.rejects(client.getProject("invalid-payload"), SchemaValidationError);
  assert.deepEqual(await client.getProjectState("demo"), state);
  const stateEvents: ProjectEventsStreamEvent[] = [];
  for await (const event of client.streamProjectEvents("demo", { after: 3 }))
    stateEvents.push(event);
  assert.equal(new URL(requests.at(-1)?.url ?? "").searchParams.get("after"), "3");
  assert.deepEqual(stateEvents, [
    { type: "snapshot", seq: 4, state },
    { type: "event", event: ev },
    { type: "live", router: { activity: "running" } },
    { type: "removed", projectId: "demo" },
  ]);
  const convEvents: ConversationStreamEvent[] = [];
  for await (const e of client.streamRouter("demo", { lastEventId: "4" })) convEvents.push(e);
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
    for await (const _e of client.streamRouter("unsafe")) {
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
  const client = new EeveeClient({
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

test("createEeveeClient flat surface and scoped mcp()/skills() dispatch routes", async () => {
  const skillsList = { skills: [], diagnostics: [], globalPolicy: {} };
  const globalMcp = { servers: { docs: { command: "docs-mcp" } }, status: [] };
  const projectMcp = { globalServers: {}, projectServers: {}, effectiveServers: {}, status: [] };
  const options = {
    baseUrl: "http://127.0.0.1:4173",
    fetch: async (input: string | URL | Request) => {
      const apiPath = new URL(String(input)).pathname.slice(4);
      if (apiPath === "/health")
        return Response.json({ ok: true, protocolVersion: PROTOCOL_VERSION, engineVersion: "1" });
      if (apiPath === "/ready") return Response.json({ ready: true, issues: [] });
      if (apiPath === "/projects") return Response.json({ projects: [] });
      if (apiPath === "/providers") return Response.json({ providers: [] });
      if (apiPath === "/projects/demo/router/entries") return Response.json({ entries: [] });
      if (apiPath === "/projects/demo/inbox/inb-1/dismiss")
        return Response.json({ item: makeSampleInboxItem("inb-1", "dismissed") });
      if (apiPath === "/mcp") return Response.json(globalMcp);
      if (apiPath === "/projects/proj%201/mcp") return Response.json(projectMcp);
      if (apiPath.endsWith("/logs"))
        return Response.json({
          server: "srv a",
          lines: [apiPath.includes("/projects/") ? "p1" : "g1"],
        });
      if (apiPath.includes("/skills")) return Response.json(skillsList);
      return Response.json({ code: "not_found", message: "missing" }, { status: 404 });
    },
  };
  assert.equal(new EeveeClient(options) instanceof EeveeClient, true);
  assert.equal(createEeveeClient(options) instanceof EeveeClient, false);
  for (const client of [new EeveeClient(options), createEeveeClient(options)]) {
    for (const removed of "settings projects router tickets inbox providers".split(" "))
      assert.equal(removed in client, false);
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
    assert.deepEqual(await client.mcp().getState(), globalMcp);
    assert.deepEqual(await client.mcp().getLogs("srv a"), { server: "srv a", lines: ["g1"] });
    assert.deepEqual(await client.mcp("proj 1").getState(), projectMcp);
    assert.deepEqual(await client.mcp("proj 1").getLogs("srv a"), {
      server: "srv a",
      lines: ["p1"],
    });
    assert.deepEqual(await client.skills().list(), skillsList);
    assert.deepEqual(await client.skills("proj 1").putPolicy({ policy: null }), skillsList);
  }
});

test("doc and Worker notice parsers, task helpers, and MCP config schemas", () => {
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
          run: 1,
          ticketId: "tk-0a1b2c3d",
          status: "review",
          conversationId: 3,
          title: "Docs",
          body: "Ready",
          editedPaths: [],
        },
      ],
    },
    {
      type: "ticket_message",
      ticketId: "tk-0a1b2c3d",
      conversationId: 3,
      run: 1,
      body: "Question",
    },
    {
      type: "inbox_answered",
      inboxId: "inb-1",
      kind: "question",
      questions: ["Proceed?"],
      answers: ["yes"],
    },
    { type: "inbox_dismissed", inboxId: "inb-2", kind: "failure", subject: "Broke" },
  ];
  for (const notice of notices) {
    ok(NoticeDataSchema, notice);
    assert.deepEqual(parseNoticeData(notice), notice);
  }
  assert.equal(parseNoticeData({ type: "ticket_reports", reports: [] }), undefined);
  for (const legacy of [
    { type: "worker_failed", workerId: "worker-a1b2c3", workerName: "b", reason: "boom" },
    { type: "question_answered", questionId: "q1", answers: ["yes"] },
    { type: "ticket_report", ticketId: "tk-0a1b2c3d", conversationId: 3 },
  ])
    assert.equal(parseNoticeData(legacy), undefined);
  const taskNote = { taskId: "task-1", status: "completed", command: "npm test", exitCode: 0 };
  assert.deepEqual(parseTaskNotificationData(taskNote), taskNote);
  assert.equal(TASK_FILTER_MAX_CONTEXT_LINES, 5);
  for (const s of ["queued", "running", "stopping"] as const) {
    assert.equal(isActiveTaskStatus(s), true);
    assert.equal(isTerminalTaskStatus(s), false);
  }
  for (const s of ["completed", "failed", "timed_out", "cancelled", "interrupted"] as const) {
    assert.equal(isActiveTaskStatus(s), false);
    assert.equal(isTerminalTaskStatus(s), true);
  }
  assert.equal(buildTaskLineMatcher("ERR")("Fatal error occurred"), true);
  assert.equal(buildTaskLineMatcher("ERR")("all good"), false);
  const re = buildTaskLineMatcher("/fail-\\d+/gi");
  assert.equal(re("FAIL-1"), true);
  assert.equal(re("fail-2"), true);
  assert.throws(() => buildTaskLineMatcher(""), /must not be empty/);
  assert.throws(() => buildTaskLineMatcher("/[unclosed/"), /Invalid filter/);
  ok(McpStdioServerConfigSchema, { command: "npx" });
  ok(McpHttpServerConfigSchema, { type: "http", url: "http://127.0.0.1:8080/mcp" });
  bad(McpServerConfigSchema, { enabled: false });
  ok(PutGlobalMcpConfigRequestSchema, { servers: { docs: { command: "docs-mcp" } } });
  bad(PutGlobalMcpConfigRequestSchema, { servers: { docs: {} } });
  ok(UpsertGlobalMcpServerRequestSchema, { config: { url: "https://docs.example/mcp" } });
  bad(UpsertGlobalMcpServerRequestSchema, { config: {} });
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
  assert.equal(MCP_SERVER_NAME_RE.test("my-mcp_1"), true);
  assert.equal(DEFAULT_MCP_EXPOSURE, "direct");
  assert.equal(normalizeMcpExposure("bogus"), "direct");
  assert.equal(isMcpOverrideEntry({ enabled: false }), true);
  assert.equal(isMcpHttpConfig({ url: "https://x.test/mcp" }), true);
  assert.equal(isMcpStdioConfig({ command: "npx" }), true);
  const matchA = { command: "npx", args: ["-y", "srv"], env: { B: "2", A: "1" }, enabled: false };
  const matchB = { command: "npx", args: ["-y", "srv"], env: { A: "1", B: "2" }, enabled: true };
  assert.equal(mcpConnectionFieldsMatch(matchA, matchB), true);
  assert.equal(validateProviderBaseUrl("https://x.test/v1"), undefined);
  assert.equal(validateProviderBaseUrl("file:///tmp/x"), "Base URL must use http or https");
  assert.equal(providerBaseUrlPlaceholder("anthropic-messages"), "https://api.anthropic.com");
  assert.equal(
    modelCatalogUrl(new URL("https://a.com"), "anthropic-messages").toString(),
    "https://a.com/v1/models",
  );
  assert.equal(
    describeProviderConnectionUrl("https://a.com", "anthropic-messages"),
    "https://a.com/v1/models",
  );
  assert.deepEqual(describeProviderConnectionNote("https://x.test/v1/v1", "openai-completions"), {
    text: "https://x.test/v1/v1/models",
    warning: true,
  });
});

test("tool details parsers and diagnostics", () => {
  const grep = { kind: "grep", matches: [{ file: "a.ts", line: 1, text: "x" }], truncated: true };
  assert.deepEqual(parseGrepToolDetails(grep), grep);
  for (const v of [
    { kind: "grep", matches: [{ file: "a", line: 0, text: "" }] },
    { kind: "s", matches: [] },
    null,
  ])
    assert.equal(parseGrepToolDetails(v), undefined);
  const shell = { kind: "shell", shell: "bash", command: "npm test", exitCode: 0 };
  assert.deepEqual(parseShellToolDetails(shell), shell);
  const ps = parseShellToolDetails({ kind: "shell", shell: "powershell", command: "ls" });
  assert.equal(ps?.shell, "powershell");
  assert.equal(parseShellToolDetails({ kind: "shell", shell: "zsh", command: "ls" }), undefined);
  assert.equal(parseShellToolDetails({ kind: "shell", shell: "bash" }), undefined);
  const item = { ...makeSampleInboxItem("inb-7"), ticketId: "tk-0a1b2c3d" };
  const ask = { kind: "ask_user", item };
  assert.deepEqual(parseAskUserToolDetails(ask), ask);
  assert.equal(parseAskUserToolDetails({ kind: "ask_user", item: { id: "bad" } }), undefined);
  assert.equal(parseAskUserToolDetails(undefined), undefined);
  const diagnostics = [{ severity: "warning", message: "Truncated", code: "output_truncated" }];
  const validData = { diagnostics, exitCode: 0 };
  ok(ToolResultEntryDataSchema, validData);
  assert.deepEqual(parseToolResultDiagnostics(validData), diagnostics);
  for (const v of [
    { diagnostics: [] },
    {},
    undefined,
    null,
    "x",
    { diagnostics: "no" },
    { diagnostics: [{ severity: 1 }] },
  ])
    assert.equal(parseToolResultDiagnostics(v), undefined);
});

test("redaction classification, redacting, and non-destructive merge", () => {
  const braced = `${"$"}{API_KEY}`;
  assert.equal(REDACTED_SECRET, "[REDACTED]");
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

test("ConfigBundle and PATCH schema contracts", () => {
  const bundle = {
    version: 1 as const,
    settings: {},
    modelProfiles: { profiles: [] },
    mcpServers: {},
  };
  ok(ConfigBundleSchema, bundle);
  const dreamerBackup = {
    ...bundle,
    settings: { models: { dreamer: { provider: "custom", modelId: "dream" } } },
  };
  assert.deepEqual(parseConfigBackup(dreamerBackup), dreamerBackup);
  const legacy = { ...bundle, settings: { ...dreamerBackup.settings, workerKeepRecentRatio: 0.2 } };
  assert.deepEqual(parseConfigBackup(legacy), dreamerBackup);
  assert.equal(legacy.settings.workerKeepRecentRatio, 0.2);
  const emptyRoleUsage = { totalTokens: 0, cost: 0 };
  ok(ProjectUsageResponseSchema, {
    projectId: "demo",
    usage: { models: {}, tools: {} },
    byRole: {
      router: emptyRoleUsage,
      worker: emptyRoleUsage,
      compaction: emptyRoleUsage,
      dreamer: emptyRoleUsage,
    },
  });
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
  const client = new EeveeClient({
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
