import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  contentText,
  createModels,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import {
  ApiErrorSchema,
  InboxItemResponseSchema,
  KillTicketTaskResponseSchema,
  ListEntriesResponseSchema,
  ListTicketTasksResponseSchema,
  OkResponseSchema,
  parseWithSchema,
  ReadTicketTaskResponseSchema,
  TicketViewResponseSchema,
} from "@eevee/protocol";
import { EeveeApiError, EeveeClient, type TaskStreamEvent } from "@eevee/protocol/client";
import { startForegroundEngine } from "../src/index.ts";

const MODEL_ID = "faux-1";

function messageText(message: Message): string {
  if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
    return contentText(message.content);
  }
  return "";
}

function lastMessage(context: TranscriptContext): Message | undefined {
  return context.messages.findLast((message) => message.role !== "system");
}

async function waitFor(
  check: () => Promise<boolean> | boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "eevee-engine-4b-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("router, ticket, inbox, and task routes enforce bearer auth, 405 Allow headers, and strict param/query validation", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const auth = { Authorization: `Bearer ${foreground.token}` };
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const created = await client.createProject({ workspaces: [ws], title: "Validation" });
      const projectId = created.project.id;

      const unauthRoutes: [string, string][] = [
        ["GET", `/projects/${projectId}/router/entries`],
        ["POST", `/projects/${projectId}/router/pause`],
        ["POST", `/projects/${projectId}/router/retry`],
        ["POST", `/projects/${projectId}/inbox/inb-1/answer`],
        ["POST", `/projects/${projectId}/inbox/inb-1/dismiss`],
        ["POST", `/projects/${projectId}/tickets`],
        ["PATCH", `/projects/${projectId}/tickets/ticket-a1b2c3`],
        ["DELETE", `/projects/${projectId}/tickets/ticket-a1b2c3`],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/start`],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/send`],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/pause`],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/retry`],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/accept`],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/cancel`],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/fork`],
        ["GET", `/projects/${projectId}/tickets/ticket-a1b2c3/tasks`],
        ["GET", `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1`],
        ["GET", `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1/stream`],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1/kill`],
      ];
      for (const [method, path] of unauthRoutes) {
        const res = await fetch(`${foreground.url}/api${path}`, { method });
        assert.equal(res.status, 401);
        assert.equal(res.headers.get("www-authenticate"), "Bearer");
        parseWithSchema(ApiErrorSchema, await res.json());
      }

      const methodChecks: [string, string, string][] = [
        ["POST", `/projects/${projectId}/router/entries`, "GET"],
        ["GET", `/projects/${projectId}/router/pause`, "POST"],
        ["GET", `/projects/${projectId}/router/retry`, "POST"],
        ["GET", `/projects/${projectId}/inbox/inb-1/answer`, "POST"],
        ["GET", `/projects/${projectId}/inbox/inb-1/dismiss`, "POST"],
        ["GET", `/projects/${projectId}/tickets`, "POST"],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3`, "PATCH, DELETE"],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/tasks`, "GET"],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1`, "GET"],
        ["POST", `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1/stream`, "GET"],
        ["GET", `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1/kill`, "POST"],
      ];
      for (const [method, path, allow] of methodChecks) {
        const res = await fetch(`${foreground.url}/api${path}`, { method, headers: auth });
        assert.equal(res.status, 405);
        assert.equal(res.headers.get("allow"), allow);
        parseWithSchema(ApiErrorSchema, await res.json());
      }

      const invalidRequests: [string, RequestInit][] = [
        [`/projects/${projectId}/router/entries?limit=0`, { method: "GET", headers: auth }],
        [`/projects/${projectId}/router/entries?limit=501`, { method: "GET", headers: auth }],
        [`/projects/${projectId}/router/entries?order=sideways`, { method: "GET", headers: auth }],
        [`/projects/${projectId}/router/entries?minEntryId=0`, { method: "GET", headers: auth }],
        [`/projects/${projectId}/router/entries?maxEntryId=abc`, { method: "GET", headers: auth }],
        [
          `/projects/${projectId}/router/entries?cursor=not!valid`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/inbox/bad-id/answer`,
          {
            method: "POST",
            headers: { ...auth, "Content-Type": "application/json" },
            body: JSON.stringify({ answers: ["ok"] }),
          },
        ],
        [
          `/projects/${projectId}/inbox/inb-1/answer`,
          {
            method: "POST",
            headers: { ...auth, "Content-Type": "application/json" },
            body: JSON.stringify({ answers: [] }),
          },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/%20`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks?status=bogus`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks?limit=0`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks?limit=101`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?mode=middle`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?bytes=0`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?sinceBytes=-1`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?endByte=-1`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?filter=`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?filter=${encodeURIComponent("/[/")}`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?filter=ok&contextLines=-1`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?filter=ok&contextLines=6`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1?contextLines=1`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1/stream?mode=middle`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1/stream?bytes=0`,
          { method: "GET", headers: auth },
        ],
        [
          `/projects/${projectId}/tickets/ticket-a1b2c3/tasks/task-1/stream?sinceBytes=-1`,
          { method: "GET", headers: auth },
        ],
      ];
      for (const [path, init] of invalidRequests) {
        const res = await fetch(`${foreground.url}/api${path}`, init);
        assert.equal(res.status, 400, `expected 400 for ${init.method} ${path}`);
        parseWithSchema(ApiErrorSchema, await res.json());
      }
    } finally {
      await foreground.close();
    }
  });
});

test("listRouterEntries paginates ascending/descending, enforces min/max bounds, and rejects bad cursors", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([
      () => fauxAssistantMessage("reply 1"),
      () => fauxAssistantMessage("reply 2"),
      () => fauxAssistantMessage("reply 3"),
    ]);

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const created = await client.createProject({ workspaces: [ws], title: "History" });
      const projectId = created.project.id;
      const handle = await foreground.engine.openProject(projectId);

      for (const text of ["msg 1", "msg 2", "msg 3"]) {
        await client.sendRouterMessage(projectId, { text });
        await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      }

      const ascEntries: number[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await client.listRouterEntries(projectId, {
          order: "ascending",
          limit: 2,
          ...(cursor === undefined ? {} : { cursor }),
        });
        parseWithSchema(ListEntriesResponseSchema, page);
        ascEntries.push(...page.entries.map((entry) => entry.id));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor !== undefined);

      assert.ok(pages >= 3);
      assert.ok(ascEntries.length >= 6);
      assert.deepEqual(
        ascEntries,
        [...ascEntries].sort((a, b) => a - b),
      );

      const descEntries: number[] = [];
      cursor = undefined;
      do {
        const page = await client.listRouterEntries(projectId, {
          order: "descending",
          limit: 2,
          ...(cursor === undefined ? {} : { cursor }),
        });
        parseWithSchema(ListEntriesResponseSchema, page);
        descEntries.push(...page.entries.map((entry) => entry.id));
        cursor = page.nextCursor;
      } while (cursor !== undefined);

      assert.deepEqual([...descEntries].reverse(), ascEntries);

      const lo = ascEntries[1];
      const hi = ascEntries[ascEntries.length - 2];
      assert.ok(lo !== undefined && hi !== undefined);
      const bounded = await client.listRouterEntries(projectId, {
        order: "ascending",
        minEntryId: lo,
        maxEntryId: hi,
        limit: 50,
      });
      assert.deepEqual(
        bounded.entries.map((entry) => entry.id),
        ascEntries.slice(1, -1),
      );

      const firstAscPage = await client.listRouterEntries(projectId, {
        order: "ascending",
        limit: 2,
      });
      assert.ok(firstAscPage.nextCursor !== undefined);

      const nonObjectCursors = [
        Buffer.from(JSON.stringify([1, 2]), "utf8").toString("base64url"),
        Buffer.from(JSON.stringify(null), "utf8").toString("base64url"),
        Buffer.from(JSON.stringify("string"), "utf8").toString("base64url"),
        Buffer.from("{not-json", "utf8").toString("base64url"),
        Buffer.from(JSON.stringify({ after: "bad" }), "utf8").toString("base64url"),
      ];
      for (const badCursor of nonObjectCursors) {
        await assert.rejects(
          client.listRouterEntries(projectId, { cursor: badCursor }),
          (error: unknown) =>
            error instanceof EeveeApiError &&
            error.status === 400 &&
            error.error.code === "invalid_query",
        );
      }

      await assert.rejects(
        client.listRouterEntries(projectId, {
          order: "descending",
          cursor: firstAscPage.nextCursor,
        }),
        (error: unknown) =>
          error instanceof EeveeApiError &&
          error.status === 400 &&
          error.error.code === "invalid_query",
      );
    } finally {
      await foreground.close();
    }
  });
});

test("pause and retry enforce failed-only retry, handle active runs and model errors, and reject unknown/closed tickets", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    let ticket1Started!: () => void;
    const ticket1StartedPromise = new Promise<void>((resolve) => {
      ticket1Started = resolve;
    });
    let releaseTicket1!: () => void;
    const ticket1Gate = new Promise<void>((resolve) => {
      releaseTicket1 = resolve;
    });
    let ticket1SlowUsed = false;
    let ticketModelFailOnce = true;
    let routerFailOnce = true;

    const brain: FauxResponseFactory = async (context, streamOptions) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("slow-ticket-1")) {
          if (!ticket1SlowUsed) {
            ticket1SlowUsed = true;
            ticket1Started();
            await new Promise<void>((resolve) => {
              const onAbort = () => resolve();
              if (streamOptions?.signal?.aborted) {
                resolve();
                return;
              }
              streamOptions?.signal?.addEventListener("abort", onAbort, { once: true });
              void ticket1Gate.then(() => {
                streamOptions?.signal?.removeEventListener("abort", onAbort);
                resolve();
              });
            });
            if (streamOptions?.signal?.aborted) {
              return fauxAssistantMessage("", { stopReason: "aborted" });
            }
          }
          return fauxAssistantMessage("ticket-1-initial-ok");
        }
        if (text.includes("trigger-ticket-error")) {
          if (ticketModelFailOnce) {
            ticketModelFailOnce = false;
            return fauxAssistantMessage("", {
              stopReason: "error",
              errorMessage: "invalid_api_key",
            });
          }
          return fauxAssistantMessage("ticket-1-recovered");
        }
        if (text.includes("queued-ticket-2")) {
          return fauxAssistantMessage("ticket-2-done");
        }
        if (text.includes("trigger-router-error")) {
          if (routerFailOnce) {
            routerFailOnce = false;
            return fauxAssistantMessage("", {
              stopReason: "error",
              errorMessage: "router_transient_error",
            });
          }
          return fauxAssistantMessage("router-recovered");
        }
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 30 }, () => brain));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      maxActiveWorkers: 1,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const created = await client.createProject({ workspaces: [ws], title: "Intervention" });
      const projectId = created.project.id;
      const handle = await foreground.engine.openProject(projectId);

      await assert.rejects(
        client.pauseTicket(projectId, "ticket-999999"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );
      await assert.rejects(
        client.retryTicket(projectId, "ticket-999999"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );

      const d1 = await client.createTicket(projectId, { title: "First", body: "slow-ticket-1" });
      const d2 = await client.createTicket(projectId, { title: "Second", body: "queued-ticket-2" });
      const t1 = d1.ticket.ticket.id;
      const t2 = d2.ticket.ticket.id;

      await client.startTicket(projectId, t1);
      await ticket1StartedPromise;
      await client.startTicket(projectId, t2);

      await assert.rejects(
        client.retryTicket(projectId, t1),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "invalid_action",
      );
      await assert.rejects(
        client.retryTicket(projectId, t2),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "invalid_action",
      );

      const paused = await client.pauseTicket(projectId, t1);
      parseWithSchema(TicketViewResponseSchema, paused);

      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets.find((v) => v.ticket.id === t1)?.activity === "idle";
      }, "t1 pause to settle to idle");

      // Deliberate pause settles to idle, not failed -> retry must be rejected
      await assert.rejects(
        client.retryTicket(projectId, t1),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "invalid_action",
      );

      // Trigger a real failure, then retry
      await client.sendTicketMessage(projectId, t1, { text: "trigger-ticket-error" });
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.tickets.find((v) => v.ticket.id === t1)?.activity === "failed";
      }, "t1 to reach failed activity");

      const retried = await client.retryTicket(projectId, t1);
      parseWithSchema(TicketViewResponseSchema, retried);
      assert.ok((retried.ticket.ticket.execution?.epoch ?? 0) >= 2);

      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        const view = state.tickets.find((v) => v.ticket.id === t1);
        if (view?.activity !== "idle") return false;
        const entries = await client.listTicketEntries(projectId, t1, { limit: 100 });
        return entries.entries.some((e) => JSON.stringify(e).includes("ticket-1-recovered"));
      }, "t1 retry recovery");

      await client.acceptTicket(projectId, t1, { note: "done" });
      await assert.rejects(
        client.retryTicket(projectId, t1),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "invalid_action",
      );

      // Router retry is also failed-only
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);
      await assert.rejects(
        client.retryRouter(projectId),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "invalid_action",
      );

      await client.sendRouterMessage(projectId, { text: "trigger-router-error" });
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.router.activity === "failed";
      }, "router to reach failed activity");

      const routerRetry = await client.retryRouter(projectId);
      parseWithSchema(OkResponseSchema, routerRetry);
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        if (state.router.activity !== "idle") return false;
        const entries = await client.listRouterEntries(projectId, { order: "descending" });
        return entries.entries.some((e) => JSON.stringify(e).includes("router-recovered"));
      }, "router retry recovery");
    } finally {
      releaseTicket1();
      await foreground.close();
    }
  });
});

test("answerInbox and dismissInbox handle valid answers, 404, 400 count mismatch, and 409 inbox_closed", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("ask-me")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("ask_user", {
                questions: [
                  { question: "Port?", options: ["3000", "8080"], recommended: "3000" },
                  { question: "Host?" },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("User answered inbox item inb-1")) {
          return fauxAssistantMessage("using port 8080 on localhost");
        }
        if (text.includes("User dismissed review inbox item")) {
          return fauxAssistantMessage("noted dismissed review");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "ask_user") {
        return fauxAssistantMessage("waiting for user answers");
      }
      return fauxAssistantMessage("ok");
    };
    faux.setResponses(Array.from({ length: 15 }, () => brain));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const created = await client.createProject({ workspaces: [ws], title: "Inbox" });
      const projectId = created.project.id;
      const handle = await foreground.engine.openProject(projectId);

      await assert.rejects(
        client.answerInbox(projectId, "inb-99", { answers: ["a"] }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "inbox_not_found",
      );
      await assert.rejects(
        client.dismissInbox(projectId, "inb-99"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "inbox_not_found",
      );

      await client.sendRouterMessage(projectId, { text: "ask-me" });
      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        return state.inbox.some((item) => item.id === "inb-1" && item.status === "pending");
      }, "inbox item inb-1 to be recorded");

      await assert.rejects(
        client.answerInbox(projectId, "inb-1", { answers: ["only-one"] }),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 400 &&
          err.error.code === "invalid_request",
      );

      const answered = await client.answerInbox(projectId, "inb-1", {
        answers: ["8080", "localhost"],
      });
      parseWithSchema(InboxItemResponseSchema, answered);
      assert.equal(answered.item.id, "inb-1");
      assert.equal(answered.item.status, "answered");
      assert.equal(answered.item.payload.kind, "question");
      if (answered.item.payload.kind === "question") {
        assert.deepEqual(answered.item.payload.answers, ["8080", "localhost"]);
      }

      await assert.rejects(
        client.answerInbox(projectId, "inb-1", { answers: ["8080", "localhost"] }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "inbox_closed",
      );

      await waitFor(async () => {
        const page = await client.listRouterEntries(projectId, { order: "descending" });
        return page.entries.some((entry) =>
          JSON.stringify(entry).includes("using port 8080 on localhost"),
        );
      }, "router to resume after inbox answer");

      const reviewItem = await handle.inbox.create(
        { kind: "review", summary: "Check generated output" },
        BACKGROUND_CONTEXT,
      );
      const dismissed = await client.dismissInbox(projectId, reviewItem.id);
      parseWithSchema(InboxItemResponseSchema, dismissed);
      assert.equal(dismissed.item.id, reviewItem.id);
      assert.equal(dismissed.item.status, "dismissed");

      await assert.rejects(
        client.dismissInbox(projectId, reviewItem.id),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "inbox_closed",
      );
      await assert.rejects(
        client.answerInbox(projectId, reviewItem.id, { response: "too late" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 409 && err.error.code === "inbox_closed",
      );
      await waitFor(async () => {
        const page = await client.listRouterEntries(projectId, { order: "descending" });
        return page.entries.some((entry) =>
          JSON.stringify(entry).includes("noted dismissed review"),
        );
      }, "router to receive dismiss notice");
    } finally {
      await foreground.close();
    }
  });
});

test("readTicketTask supports head/tail/sinceBytes and killTicketTask cancels task and wakes Worker with cancelled-by-user notice", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    const longTaskCmd = `${nodeBin} -e 'let i=0; const t=setInterval(()=>{ i++; process.stdout.write("tick-"+i+"\\n"); }, 50); setTimeout(()=>clearInterval(t), 15000);'`;

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("launch-bg-task")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: longTaskCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("cancelled by the user")) {
          return fauxAssistantMessage("worker noted user cancellation");
        }
        if (text.includes("worker noted user cancellation")) {
          return fauxAssistantMessage("router acknowledged cancellation");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("started background task-1");
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 15 }, () => brain));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const created = await client.createProject({ workspaces: [ws], title: "Tasks" });
      const projectId = created.project.id;

      const ticket = await client.createTicket(projectId, { title: "Runner" });
      const ticketId = ticket.ticket.ticket.id;
      await client.startTicket(projectId, ticketId, { prompt: "launch-bg-task" });

      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        const view = state.tickets.find((t) => t.ticket.id === ticketId);
        return view?.tasks.some((t) => t.id === "task-1" && t.status === "running") ?? false;
      }, "ticket task-1 to start running");

      await waitFor(async () => {
        const entries = await client.listTicketEntries(projectId, ticketId, { order: "ascending" });
        return entries.entries.some((e) => JSON.stringify(e).includes("started background task-1"));
      }, "ticket initial turn to settle");

      let slice1 = await client.readTicketTask(projectId, ticketId, "task-1", {
        mode: "head",
        bytes: 256,
      });
      await waitFor(async () => {
        slice1 = await client.readTicketTask(projectId, ticketId, "task-1", {
          mode: "head",
          bytes: 256,
        });
        return slice1.output.text.includes("tick-1\n") && slice1.output.text.includes("tick-2\n");
      }, "initial background output ticks");
      parseWithSchema(ReadTicketTaskResponseSchema, slice1);

      const firstCursor = slice1.output.endByte;
      assert.ok(firstCursor > 0);

      let incremental = await client.readTicketTask(projectId, ticketId, "task-1", {
        sinceBytes: firstCursor,
      });
      await waitFor(async () => {
        incremental = await client.readTicketTask(projectId, ticketId, "task-1", {
          sinceBytes: firstCursor,
        });
        return incremental.output.endByte > firstCursor;
      }, "incremental output after firstCursor");
      parseWithSchema(ReadTicketTaskResponseSchema, incremental);
      assert.equal(incremental.output.fromByte, firstCursor);
      assert.equal(incremental.output.text.includes("tick-1\n"), false);

      const tailRead = await client.readTicketTask(projectId, ticketId, "task-1", {
        mode: "tail",
        bytes: 256,
      });
      parseWithSchema(ReadTicketTaskResponseSchema, tailRead);
      assert.ok(tailRead.output.text.length > 0);

      await assert.rejects(
        client.readTicketTask(projectId, "ticket-999999", "task-1"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );
      await assert.rejects(
        client.killTicketTask(projectId, "ticket-999999", "task-1"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );

      await assert.rejects(
        client.readTicketTask(projectId, ticketId, "task-999"),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 404 && err.error.code === "task_not_found",
      );
      await assert.rejects(
        client.killTicketTask(projectId, ticketId, "task-999"),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 404 && err.error.code === "task_not_found",
      );

      const killed = await client.killTicketTask(projectId, ticketId, "task-1");
      parseWithSchema(KillTicketTaskResponseSchema, killed);
      assert.equal(killed.task.status, "cancelled");
      assert.equal(killed.task.cancelReason, "user");

      await assert.rejects(
        client.killTicketTask(projectId, ticketId, "task-1"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 409 &&
          err.error.code === "task_not_running",
      );

      await waitFor(async () => {
        const ticketEntries = await client.listTicketEntries(projectId, ticketId, { limit: 500 });
        const routerEntries = await client.listRouterEntries(projectId, { limit: 500 });
        return (
          ticketEntries.entries.some((e) =>
            JSON.stringify(e).includes("worker noted user cancellation"),
          ) &&
          routerEntries.entries.some((e) =>
            JSON.stringify(e).includes("router acknowledged cancellation"),
          )
        );
      }, "worker and router to settle after user kill steer notice");

      const ticketAfterKill = await client.listTicketEntries(projectId, ticketId, { limit: 500 });
      assert.ok(
        ticketAfterKill.entries.some((e) => JSON.stringify(e).includes("cancelled by the user")),
      );

      const handle = await foreground.engine.openProject(projectId);
      const stateBeforeCheck = await client.getProjectState(projectId);
      const convId = stateBeforeCheck.tickets.find((t) => t.ticket.id === ticketId)?.ticket
        .execution?.conversationId;
      assert.ok(convId !== undefined);
      await waitFor(async () => {
        const live = await handle.harness.snapshot(
          LiveDoc,
          convId as ConversationId,
          BACKGROUND_CONTEXT,
        );
        return live?.run === undefined;
      }, "ticket conversation to go idle after user kill wrap-up");
      await handle.root.waitForIdle(BACKGROUND_CONTEXT);

      const stateAfterKill = await client.getProjectState(projectId);
      const finalView = stateAfterKill.tickets.find((t) => t.ticket.id === ticketId);
      assert.equal(finalView?.activity, "idle");
      assert.equal(finalView?.activeTaskCount, 0);
    } finally {
      await foreground.close();
    }
  });
});

test("listTicketTasks, filtered/paged readTicketTask, ambiguous prefix 400, and streamTicketTask SSE", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    const finishedLogCmd = `${nodeBin} -e 'for (let i = 1; i <= 12; i++) console.log(i === 5 ? "ERR: boom-marker" : i === 9 ? "WARN: warn-marker" : "line-" + i);'`;
    const liveStreamCmd = `${nodeBin} -e 'console.log("init-✓"); setTimeout(() => console.log("chunk-1-🦀"), 100); setTimeout(() => { console.log("chunk-2"); process.exit(0); }, 250);'`;
    const killStreamCmd = `${nodeBin} -e 'console.log("kill-start"); const t = setInterval(() => console.log("kill-tick"), 60); setTimeout(() => clearInterval(t), 15000);'`;

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user") {
        const text = messageText(last);
        if (text.includes("run-finished-logs")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: finishedLogCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("launch-live-stream")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: liveStreamCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("launch-kill-stream")) {
          return fauxAssistantMessage(
            [fauxToolCall("bash", { command: killStreamCmd, background: true })],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("launch-extra-task")) {
          return fauxAssistantMessage(
            [
              fauxToolCall("bash", {
                command: `${nodeBin} -e 'console.log("ok")'`,
                background: true,
              }),
            ],
            { stopReason: "toolUse" },
          );
        }
        if (text.includes("Background task")) {
          return fauxAssistantMessage("worker noted task event");
        }
        if (text.includes("worker noted task event")) {
          return fauxAssistantMessage("router noted worker wrap-up");
        }
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("started background command");
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 60 }, () => brain));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const created = await client.createProject({ workspaces: [ws], title: "TaskStream" });
      const projectId = created.project.id;

      const ticket = await client.createTicket(projectId, { title: "Streamer" });
      const ticketId = ticket.ticket.ticket.id;
      await client.startTicket(projectId, ticketId, { prompt: "run-finished-logs" });

      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        const view = state.tickets.find((t) => t.ticket.id === ticketId);
        return view?.tasks.some((t) => t.id === "task-1" && t.status === "completed") ?? false;
      }, "task-1 to complete");

      await assert.rejects(
        client.listTicketTasks(projectId, "ticket-999999"),
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );
      const listedAll = await client.listTicketTasks(projectId, ticketId);
      parseWithSchema(ListTicketTasksResponseSchema, listedAll);
      assert.equal(listedAll.tasks.length, 1);
      assert.equal(listedAll.tasks[0]?.status, "completed");
      assert.equal(
        (await client.listTicketTasks(projectId, ticketId, { status: "active" })).tasks.length,
        0,
      );
      assert.equal(
        (await client.listTicketTasks(projectId, ticketId, { status: "finished" })).tasks.length,
        1,
      );

      const headPart = await client.readTicketTask(projectId, ticketId, "task-1", {
        mode: "head",
        bytes: 256,
      });
      assert.ok(headPart.output.totalBytes > 40);
      const midSlice = await client.readTicketTask(projectId, ticketId, "task-1", {
        mode: "tail",
        bytes: 256,
        endByte: Math.floor(headPart.output.totalBytes / 2),
      });
      assert.ok(midSlice.output.endByte <= Math.floor(headPart.output.totalBytes / 2));
      assert.equal(midSlice.output.text.includes("line-12"), false);

      const substrFiltered = await client.readTicketTask(projectId, ticketId, "task-1", {
        filter: "BOOM-MARKER",
        contextLines: 1,
      });
      assert.equal(substrFiltered.output.matchedLines, 1);
      assert.equal(substrFiltered.output.totalMatchedLines, 1);
      assert.equal(substrFiltered.output.scanTruncated, false);
      assert.ok(substrFiltered.output.text.includes("4- line-4"));
      assert.ok(substrFiltered.output.text.includes("5: ERR: boom-marker"));
      assert.ok(substrFiltered.output.text.includes("6- line-6"));

      const regexFiltered = await client.readTicketTask(projectId, ticketId, "task-1", {
        filter: "/(boom|warn)-marker/i",
        contextLines: 0,
      });
      assert.equal(regexFiltered.output.matchedLines, 2);
      assert.equal(regexFiltered.output.totalMatchedLines, 2);
      assert.ok(regexFiltered.output.text.includes("5: ERR: boom-marker"));
      assert.ok(regexFiltered.output.text.includes("9: WARN: warn-marker"));

      await assert.rejects(
        client.readTicketTask(projectId, ticketId, "task-1", { filter: "/[unclosed/" }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 400 && err.error.code === "invalid_query",
      );
      await assert.rejects(
        client.readTicketTask(projectId, ticketId, "task-1", { contextLines: 1 }),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 400 && err.error.code === "invalid_query",
      );

      const terminalEvents: TaskStreamEvent[] = [];
      for await (const evt of client.streamTicketTask(projectId, ticketId, "task-1")) {
        terminalEvents.push(evt);
      }
      assert.deepEqual(
        terminalEvents.map((e) => e.type),
        ["snapshot", "end"],
      );
      if (terminalEvents[0]?.type === "snapshot") {
        assert.equal(terminalEvents[0].task.status, "completed");
        assert.ok(terminalEvents[0].output.text.includes("ERR: boom-marker"));
      }
      if (terminalEvents[1]?.type === "end") {
        assert.equal(terminalEvents[1].reason, "terminal");
      }

      await assert.rejects(
        async () => {
          for await (const _ of client.streamTicketTask(projectId, "ticket-999999", "task-1")) {
          }
        },
        (err: unknown) =>
          err instanceof EeveeApiError &&
          err.status === 404 &&
          err.error.code === "ticket_not_found",
      );
      await assert.rejects(
        async () => {
          for await (const _ of client.streamTicketTask(projectId, ticketId, "task-999")) {
          }
        },
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 404 && err.error.code === "task_not_found",
      );

      await client.sendTicketMessage(projectId, ticketId, { text: "launch-live-stream" });
      await waitFor(async () => {
        const res = await client.listTicketTasks(projectId, ticketId, { status: "active" });
        return res.tasks.some((t) => t.id === "task-2");
      }, "task-2 to start running");

      const liveEvents: TaskStreamEvent[] = [];
      for await (const evt of client.streamTicketTask(projectId, ticketId, "task-2", {
        mode: "head",
        bytes: 8192,
      })) {
        liveEvents.push(evt);
      }
      assert.equal(liveEvents[0]?.type, "snapshot");
      assert.ok(liveEvents.some((e) => e.type === "chunk"));
      const lastStatus = liveEvents.findLast((e) => e.type === "status");
      assert.ok(lastStatus?.type === "status");
      assert.equal(lastStatus.task.status, "completed");
      assert.equal(lastStatus.task.exitCode, 0);
      const lastLiveEvt = liveEvents.at(-1);
      assert.equal(lastLiveEvt?.type, "end");
      if (lastLiveEvt?.type === "end") {
        assert.equal(lastLiveEvt.reason, "completed");
      }

      let reconstructed = "";
      let expectedByte = 0;
      if (liveEvents[0]?.type === "snapshot") {
        reconstructed += liveEvents[0].output.text;
        expectedByte = liveEvents[0].output.endByte;
      }
      for (const evt of liveEvents) {
        if (evt.type !== "chunk") continue;
        assert.equal(evt.fromByte, expectedByte);
        assert.equal(evt.endByte, evt.fromByte + Buffer.byteLength(evt.text, "utf8"));
        assert.ok(evt.totalBytes >= evt.endByte);
        expectedByte = evt.endByte;
        reconstructed += evt.text;
      }
      const diskFull = await client.readTicketTask(projectId, ticketId, "task-2", {
        mode: "head",
        bytes: 48 * 1024,
      });
      assert.equal(reconstructed, diskFull.output.text);
      assert.ok(reconstructed.includes("init-✓"));
      assert.ok(reconstructed.includes("chunk-1-🦀"));
      assert.ok(reconstructed.includes("chunk-2"));

      await client.sendTicketMessage(projectId, ticketId, { text: "launch-kill-stream" });
      await waitFor(async () => {
        const res = await client.listTicketTasks(projectId, ticketId, { status: "active" });
        return res.tasks.some((t) => t.id === "task-3");
      }, "task-3 to start running");

      const killEvents: TaskStreamEvent[] = [];
      let killTriggered = false;
      const killStreamLoop = (async () => {
        for await (const evt of client.streamTicketTask(projectId, ticketId, "task-3")) {
          killEvents.push(evt);
          if (!killTriggered && (evt.type === "snapshot" || evt.type === "chunk")) {
            const combined = killEvents
              .map((item) =>
                item.type === "snapshot"
                  ? item.output.text
                  : item.type === "chunk"
                    ? item.text
                    : "",
              )
              .join("");
            if (combined.includes("kill-tick")) {
              killTriggered = true;
              void client.killTicketTask(projectId, ticketId, "task-3");
            }
          }
        }
      })();
      await killStreamLoop;
      assert.equal(killEvents[0]?.type, "snapshot");
      const finalKillStatus = killEvents.findLast((e) => e.type === "status");
      assert.ok(finalKillStatus?.type === "status");
      assert.equal(finalKillStatus.task.status, "cancelled");
      assert.equal(finalKillStatus.task.cancelReason, "user");
      const finalKillEnd = killEvents.at(-1);
      assert.equal(finalKillEnd?.type, "end");
      if (finalKillEnd?.type === "end") {
        assert.equal(finalKillEnd.reason, "completed");
      }

      for (let idx = 4; idx <= 10; idx++) {
        await client.sendTicketMessage(projectId, ticketId, { text: "launch-extra-task" });
        await waitFor(async () => {
          const res = await client.listTicketTasks(projectId, ticketId, {
            status: "finished",
            limit: 20,
          });
          return res.tasks.some((t) => t.id === `task-${idx}`);
        }, `task-${idx} to finish`);
      }

      const limited = await client.listTicketTasks(projectId, ticketId, {
        status: "finished",
        limit: 3,
      });
      assert.deepEqual(
        limited.tasks.map((t) => t.id),
        ["task-8", "task-9", "task-10"],
      );

      await assert.rejects(
        client.readTicketTask(projectId, ticketId, "1"),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 400 && err.error.code === "task_ambiguous",
      );
      await assert.rejects(
        client.killTicketTask(projectId, ticketId, "1"),
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 400 && err.error.code === "task_ambiguous",
      );
      await assert.rejects(
        async () => {
          for await (const _ of client.streamTicketTask(projectId, ticketId, "1")) {
          }
        },
        (err: unknown) =>
          err instanceof EeveeApiError && err.status === 400 && err.error.code === "task_ambiguous",
      );
    } finally {
      await foreground.close();
    }
  });
});

test("streamTicketTask closes cleanly with end reason='closed' on server shutdown", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    const idleCmd = `${nodeBin} -e 'console.log("steady"); setTimeout(() => {}, 15000);'`;

    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user" && messageText(last).includes("run-steady")) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: idleCmd, background: true })],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("running steady");
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 15 }, () => brain));

    const foreground = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });

    try {
      const client = new EeveeClient({ baseUrl: foreground.url, token: foreground.token });
      const created = await client.createProject({ workspaces: [ws], title: "CloseStream" });
      const projectId = created.project.id;

      const ticket = await client.createTicket(projectId, { title: "Keeper" });
      const ticketId = ticket.ticket.ticket.id;
      await client.startTicket(projectId, ticketId, { prompt: "run-steady" });

      await waitFor(async () => {
        const state = await client.getProjectState(projectId);
        const view = state.tickets.find((t) => t.ticket.id === ticketId);
        return view?.tasks.some((t) => t.id === "task-1" && t.status === "running") ?? false;
      }, "task-1 running before server close");

      const events: TaskStreamEvent[] = [];
      const streamDone = (async () => {
        for await (const evt of client.streamTicketTask(projectId, ticketId, "task-1")) {
          events.push(evt);
        }
      })();
      await waitFor(() => events.length >= 1, "snapshot received before server close");
      await foreground.close();
      await streamDone;
      const lastEvent = events.at(-1);
      assert.equal(lastEvent?.type, "end");
      if (lastEvent?.type === "end") {
        assert.equal(lastEvent.reason, "closed");
      }
    } finally {
      await foreground.close();
    }
  });
});

test("HTTP returns 410 log_unavailable when a finished ticket task disk log is deleted", async () => {
  await withTempDir(async (dir) => {
    const home = join(dir, "home");
    const ws = join(dir, "ws");
    await mkdir(ws, { recursive: true });
    const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
    const models = createModels();
    models.setProvider(faux.provider);

    const nodeBin = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    const quickCmd = `${nodeBin} -e 'console.log("finished-log-line");'`;
    const brain: FauxResponseFactory = (context) => {
      const last = lastMessage(context);
      if (last?.role === "user" && messageText(last).includes("run-quick")) {
        return fauxAssistantMessage(
          [fauxToolCall("bash", { command: quickCmd, background: true })],
          { stopReason: "toolUse" },
        );
      }
      if (last?.role === "toolResult" && last.toolName === "bash") {
        return fauxAssistantMessage("started quick task");
      }
      return fauxAssistantMessage("ack");
    };
    faux.setResponses(Array.from({ length: 10 }, () => brain));

    let projectId = "";
    let ticketId = "";
    let logPath = "";

    const first = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });
    try {
      const client = new EeveeClient({ baseUrl: first.url, token: first.token });
      projectId = (await client.createProject({ workspaces: [ws], title: "LogGone" })).project.id;
      ticketId = (await client.createTicket(projectId, { title: "TaskLog" })).ticket.ticket.id;
      await client.startTicket(projectId, ticketId, { prompt: "run-quick" });

      await waitFor(async () => {
        const res = await client.listTicketTasks(projectId, ticketId, { status: "finished" });
        const finished = res.tasks.find((t) => t.id === "task-1");
        if (finished?.logPath) logPath = finished.logPath;
        return finished !== undefined;
      }, "task-1 to finish");

      const beforeDelete = await client.readTicketTask(projectId, ticketId, "task-1");
      assert.match(beforeDelete.output.text, /finished-log-line/);
      assert.ok(logPath.length > 0);
    } finally {
      await first.close();
    }

    await rm(logPath, { force: true });

    const second = await startForegroundEngine({
      dataDir: home,
      port: 0,
      models,
      defaultModelSlots: {
        router: { provider: faux.provider.id, modelId: MODEL_ID },
        worker: { provider: faux.provider.id, modelId: MODEL_ID },
      },
    });
    try {
      const client = new EeveeClient({ baseUrl: second.url, token: second.token });
      const isLogUnavailable = (err: unknown): boolean =>
        err instanceof EeveeApiError && err.status === 410 && err.error.code === "log_unavailable";

      await assert.rejects(client.readTicketTask(projectId, ticketId, "task-1"), isLogUnavailable);
      await assert.rejects(async () => {
        for await (const _ of client.streamTicketTask(projectId, ticketId, "task-1")) {
        }
      }, isLogUnavailable);
    } finally {
      await second.close();
    }
  });
});
