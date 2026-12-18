import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { withdrawRouterQuestion } from "@eevee/core";
import type { QuestionId } from "@eevee/protocol";
import { EngineError } from "../src/engine-error.ts";
import { SSE_MAX_FRAME_BYTES } from "../src/http-sse.ts";
import { apiError, createRouterWork, withTestEngine } from "./helpers.ts";

test("bounded project snapshot paginates all older tickets and today pages via getProjectHistory", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const projectId = (await client.createProject({ workspaces: [dir], title: "History" })).project
      .id;
    const work = await createRouterWork(engine, projectId);

    const createdIds: string[] = [];
    for (let i = 1; i <= 70; i += 1) {
      const ticket = await work.create({ title: `Ticket ${i}` });
      createdIds.push(ticket.id);
    }

    const dates = ["2026-04-01", "2026-04-02", "2026-04-03"];
    for (const date of dates) {
      await client.editTodayPage(projectId, date, { text: `Notes for ${date}` });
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

    const olderToday = await client.getProjectHistory(projectId, { today: "2026-04-03" });
    assert.deepEqual(
      olderToday.today.map((page) => page.date),
      ["2026-04-02", "2026-04-01"],
    );
  });
});

test("getQuestion returns full question preview and rejects unknown or malformed ids", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const projectId = (await client.createProject({ workspaces: [dir], title: "Questions" }))
      .project.id;
    const handle = await engine.openProject(projectId);
    const preview = `diff --git a/app.ts b/app.ts\n+${"p".repeat(20_000)}`;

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

    const state = await client.getProjectState(projectId);
    const summary = state.questions.find((item) => item.id === created.id);
    assert.ok(summary);
    assert.equal(summary.partial, true);
    assert.equal(summary.items[0]?.options, undefined);

    const fetched = await client.getQuestion(projectId, created.id);
    assert.deepEqual(fetched.item, created);
    assert.equal(fetched.item.partial, undefined);
    assert.equal(fetched.item.items[0]?.options?.[0]?.preview, preview);

    await assert.rejects(
      client.getQuestion(projectId, "q-999"),
      apiError(404, "question_not_found"),
    );
    await assert.rejects(
      client.getQuestion(projectId, "not-a-question"),
      apiError(400, "invalid_request"),
    );
    await assert.rejects(
      client.getQuestion("missing-project", created.id),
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
      "?questions=0",
      "?questions=-2",
      "?questions=9007199254740992",
      "?today=",
      "?today=not-a-date",
      "?today=2026-00-10",
      "?today=2026-02-29",
      "?today=2026-04-31",
    ];

    for (const query of invalidQueries) {
      const response = await fetch(`${url}/api/projects/${projectId}/history${query}`);
      assert.equal(response.status, 400, `expected 400 for query "${query}"`);
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, "invalid_query", `expected invalid_query for query "${query}"`);
    }

    await assert.rejects(
      engine.projects.getHistory(projectId, {}),
      (err: unknown) =>
        err instanceof EngineError && err.status === 400 && err.code === "invalid_query",
    );
    const validLeap = await client.getProjectHistory(projectId, { today: "2024-02-29" });
    assert.deepEqual(validLeap.today, []);

    await assert.rejects(
      client.getProjectHistory("missing-project", { tickets: 1 }),
      apiError(404, "project_not_found"),
    );
  });
});

test("SSE project events snapshot stays bounded under 4MiB with 52 large-preview questions while getQuestion preserves full previews", async () => {
  await withTestEngine(async ({ client, engine, dir }) => {
    const projectId = (await client.createProject({ workspaces: [dir], title: "LargeQuestions" }))
      .project.id;
    const handle = await engine.openProject(projectId);
    const previewBody = "x".repeat(82_000);
    const questionIds: QuestionId[] = [];

    for (let i = 1; i <= 52; i += 1) {
      const created = await handle.questions.create(
        {
          items: [
            {
              question: `Large preview question ${i}`,
              options: [
                {
                  label: "Inspect",
                  description: `Option for ${i}`,
                  preview: `${i}:${previewBody}`,
                },
              ],
            },
          ],
        },
        BACKGROUND_CONTEXT,
      );
      questionIds.push(created.id);
    }

    async function snapshot() {
      const abort = new AbortController();
      const stream = client.streamProjectEvents(projectId, { signal: abort.signal });
      try {
        const first = await stream.next();
        assert.ok(!first.done && first.value.type === "snapshot");
        const { state } = first.value;
        assert.ok(Buffer.byteLength(JSON.stringify(state)) < SSE_MAX_FRAME_BYTES);
        assert.ok(state.questions.every((item) => item.partial));
        return state;
      } finally {
        abort.abort();
        await stream.return(undefined);
      }
    }
    assert.equal((await snapshot()).counts?.pendingQuestions, 52);
    for (const id of questionIds) {
      await withdrawRouterQuestion(handle.harness, id, BACKGROUND_CONTEXT);
    }
    const first = await snapshot();
    assert.equal(first.counts?.pendingQuestions, 0);
    assert.ok(first.questions.length > 0 && first.questions.length < 52);
    assert.ok(first.history?.questions !== undefined);
    const seenQuestionIds = new Set(first.questions.map((item) => item.id));
    let cursor: number | undefined = first.history.questions;
    let pages = 0;
    while (cursor !== undefined) {
      pages += 1;
      assert.ok(pages <= 10, "question history pagination should converge");
      const page = await client.getProjectHistory(projectId, { questions: cursor });
      assert.ok(page.questions.length > 0);
      for (const item of page.questions) {
        seenQuestionIds.add(item.id);
      }
      cursor = page.history?.questions;
    }

    assert.equal(seenQuestionIds.size, questionIds.length);
    for (const id of questionIds) {
      assert.ok(seenQuestionIds.has(id), `missing question ${id} after history pagination`);
    }

    const firstId = questionIds[0];
    const lastId = questionIds[51];
    assert.ok(firstId && lastId);

    const firstDetail = await client.getQuestion(projectId, firstId);
    assert.equal(firstDetail.item.status, "withdrawn");
    assert.equal(firstDetail.item.partial, undefined);
    assert.equal(firstDetail.item.items[0]?.options?.[0]?.preview, `1:${previewBody}`);

    const lastDetail = await client.getQuestion(projectId, lastId);
    assert.equal(lastDetail.item.status, "withdrawn");
    assert.equal(lastDetail.item.partial, undefined);
    assert.equal(lastDetail.item.items[0]?.options?.[0]?.preview, `52:${previewBody}`);
  });
});
