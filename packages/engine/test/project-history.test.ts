import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { withdrawRouterQuestion } from "@eevee/core";
import {
  API_PREFIX,
  ApiErrorSchema,
  MAX_QUESTION_BYTES,
  parseWithSchema,
  QuestionId,
  type RouterQuestion,
  type TicketId,
} from "@eevee/protocol";
import { EngineError } from "../src/engine-error.ts";
import { MAX_FRAME_BYTES } from "../src/live-stream.ts";
import { apiError, createRouterWork, TEST_PROJECT_ID, withTestEngine } from "./helpers.ts";

test("bounded project snapshot paginates all older closed tickets via getProjectHistory", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const projectId = (await client.createProject({ workspaces: [dir], title: "History" })).project
      .id;
    using work = await createRouterWork(engine, projectId);

    const createdIds: TicketId[] = [];
    for (let i = 1; i <= 70; i += 1) {
      const ticket = await work.create({ title: `Ticket ${i}` });
      await work.update(ticket.id, { status: "stopped", allWorkers: true });
      createdIds.push(ticket.id);
    }

    const state = await client.getProjectState(projectId);
    assert.ok(state.tickets.length > 0 && state.tickets.length < 70);
    assert.ok(state.history?.tickets !== undefined && state.history.tickets > 0);

    const seenTicketIds = new Set(state.tickets.map((ticket) => ticket.id));
    let cursor: number | undefined = state.history.tickets;
    let pages = 0;
    while (cursor !== undefined) {
      pages += 1;
      assert.ok(pages <= 10, "ticket history pagination should converge");
      const page = await client.getProjectHistory(projectId, { tickets: cursor });
      assert.ok(page.tickets.length > 0);
      for (const ticket of page.tickets) {
        seenTicketIds.add(ticket.id);
      }
      const next = page.history?.tickets;
      if (next !== undefined) {
        assert.ok(next < cursor, `expected ticket cursor to decrease (${next} < ${cursor})`);
      }
      cursor = next;
    }

    assert.equal(seenTicketIds.size, createdIds.length);
    for (const id of createdIds) {
      assert.ok(seenTicketIds.has(id), `missing ticket ${id} after history pagination`);
    }
  });
});

test("ticket search reaches Tickets outside the snapshot and validates its query", async () => {
  await withTestEngine(async ({ client, engine, dir, url }) => {
    const projectId = (await client.createProject({ workspaces: [dir], title: "Search" })).project
      .id;
    using work = await createRouterWork(engine, projectId);
    for (let i = 1; i <= 40; i += 1) {
      const ticket = await work.create({
        title: `Ticket ${i}`,
        body: i === 1 ? `${"Long. ".repeat(100)}Keep the needle & thread.` : "Plain.",
      });
      await work.update(ticket.id, { status: "stopped", allWorkers: true });
    }
    const { tickets } = await client.getProjectState(projectId);
    assert.ok(!tickets.some(({ id }) => id === "t-1"));

    const found = await client.searchTickets(projectId, { q: "needle & thread" });
    assert.deepEqual(
      found.tickets.map(({ id }) => id),
      ["t-1"],
    );
    assert.equal(found.more, false);
    const cut = await client.searchTickets(projectId, { q: "ticket", limit: 5 });
    assert.equal(cut.tickets.length, 5);
    assert.equal(cut.more, true);
    for (const query of ["", "?q=", "?q=%20", "?q=a&limit=0", "?q=a&limit=101"]) {
      const response = await fetch(`${url}${API_PREFIX}/projects/${projectId}/tickets${query}`);
      assert.equal(response.status, 400, query);
    }
  });
});

test("getQuestion returns one question and rejects unknown or malformed ids", async () => {
  await withTestEngine(async ({ client, engine, dir, url }) => {
    const projectId = (await client.createProject({ workspaces: [dir], title: "Questions" }))
      .project.id;
    using lease = await engine.acquireProject(projectId);
    const { handle } = lease;
    const preview = `diff --git a/app.ts b/app.ts\n+${"p".repeat(10_000)}`;

    const created = await handle.questions.create(
      {
        items: [
          {
            question: "Pick a patch",
            options: [
              { label: "Patch A", description: "Apply patch", preview },
              { label: "Skip", description: "Leave unchanged" },
            ],
            recommended: "Patch A",
          },
        ],
      },
      BACKGROUND_CONTEXT,
    );

    assert.deepEqual((await client.getProjectState(projectId)).questions, [created]);

    const fetched = await client.getQuestion(projectId, created.id);
    assert.deepEqual(fetched.item, created);
    assert.equal(fetched.item.items[0]?.options?.[0]?.preview, preview);

    await assert.rejects(
      client.getQuestion(projectId, QuestionId.from(999)),
      apiError(404, "question_not_found"),
    );
    const invalid = await fetch(
      `${url}${API_PREFIX}/projects/${projectId}/questions/not-a-question`,
    );
    assert.equal(invalid.status, 400);
    assert.equal(parseWithSchema(ApiErrorSchema, await invalid.json()).code, "invalid_request");
    await assert.rejects(
      client.getQuestion(TEST_PROJECT_ID, created.id),
      apiError(404, "project_not_found"),
    );
  });
});

test("project history rejects empty requests, unknown or duplicate keys, and invalid cursors", async () => {
  await withTestEngine(async ({ client, engine, url, dir }) => {
    const projectId = (await client.createProject({ workspaces: [dir], title: "Validation" }))
      .project.id;

    const invalidQueries = [
      "",
      "?foo=1",
      "?tickets=10&extra=1",
      "?tickets=10&tickets=20",
      "?tickets=0",
      "?tickets=-1",
      "?tickets=01",
      "?tickets=1.5",
      "?tickets=abc",
      "?tickets=",
      "?tickets=9007199254740992",
      "?questions=1",
    ];

    for (const query of invalidQueries) {
      const response = await fetch(`${url}${API_PREFIX}/projects/${projectId}/history${query}`);
      assert.equal(response.status, 400, `expected 400 for query "${query}"`);
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, "invalid_request", `expected invalid_request for query "${query}"`);
    }

    await assert.rejects(
      engine.projects.getHistory(projectId, { tickets: 0 }),
      (err: unknown) =>
        err instanceof EngineError && err.status === 400 && err.code === "invalid_request",
    );
    await assert.rejects(
      client.getProjectHistory(TEST_PROJECT_ID, { tickets: 1 }),
      apiError(404, "project_not_found"),
    );
  });
});

test("live snapshots carry every pending question in full, then only recent ones, within one frame", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const projectId = (await client.createProject({ workspaces: [dir], title: "LargeQuestions" }))
      .project.id;
    using lease = await engine.acquireProject(projectId);
    const { handle } = lease;
    const preview = "x".repeat(MAX_QUESTION_BYTES - 200);
    const created: RouterQuestion[] = [];
    for (let i = 1; i <= 52; i += 1)
      created.push(
        await handle.questions.create(
          { items: [{ question: `Question ${i}`, options: [{ label: "Inspect", preview }] }] },
          BACKGROUND_CONTEXT,
        ),
      );

    async function snapshot() {
      const abort = new AbortController();
      const stream = client.streamProjectEvents(projectId, { signal: abort.signal });
      try {
        const first = await stream.next();
        assert.ok(!first.done && first.value.type === "snapshot");
        const { state } = first.value;
        assert.ok(Buffer.byteLength(JSON.stringify(state)) < MAX_FRAME_BYTES);
        return state;
      } finally {
        abort.abort();
        await stream.return(undefined);
      }
    }
    assert.deepEqual((await snapshot()).questions, created);
    for (const { id } of created)
      await withdrawRouterQuestion(handle.harness, id, BACKGROUND_CONTEXT);
    const { counts, questions } = await snapshot();
    assert.equal(counts.pendingQuestions, 0);
    assert.deepEqual(
      questions.map(({ id }) => id),
      created.slice(-32).map(({ id }) => id),
    );
    const [oldest] = created;
    assert.ok(oldest);
    const { item } = await client.getQuestion(projectId, oldest.id);
    assert.equal(item.status, "withdrawn");
    assert.deepEqual(item.items, oldest.items);
  });
});
