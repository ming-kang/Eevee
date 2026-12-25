import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { QuestionId } from "@eevee/protocol";
import { ProjectError } from "../src/errors.ts";
import { createRouterQuestion } from "../src/question-ops.ts";
import { fauxResponses, lastNonSystem, messageText, openTestProject } from "./project-fixture.ts";

test("locateQuestion reads ToolTask outcome entryId in O(1) across answers and reopen", async (t) => {
  const f = await openTestProject({
    responses: fauxResponses((ctx) => {
      const last = lastNonSystem(ctx);
      if (last?.role === "user" && messageText(last).includes("Ask about storage")) {
        return fauxAssistantMessage(
          [fauxToolCall("ask_user", { questions: [{ question: "Which database?" }] })],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("Question asked.");
    }),
  });
  t.after(() => f.close());
  const { project } = f;

  await project.router.send("Ask about storage");
  await project.root.waitForIdle(BACKGROUND_CONTEXT);
  const [asked] = await project.questions.list();
  assert.ok(asked);
  const hostOnly = await project.questions.create({
    items: [{ question: "Host-created question without a tool task?" }],
  });

  const entries = (
    await project.root.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT)
  ).items;
  const toolEntry = entries.find(
    (entry) =>
      ToolResultEntry.is(entry) &&
      entry.model?.some((m) => m.role === "toolResult" && m.toolName === "ask_user" && !m.isError),
  );
  assert.ok(toolEntry);

  assert.deepEqual(await project.questions.locate(asked.id), { entryId: toolEntry.id });
  assert.deepEqual(await project.questions.locate(hostOnly.id), {});
  const wireQuestion = await project.questions.get(asked.id);
  assert.equal("askTaskId" in wireQuestion, false);

  await project.questions.answer(asked.id, { answers: ["Postgres"] });
  assert.deepEqual(await project.questions.locate(asked.id), { entryId: toolEntry.id });

  const reopened = await f.restart();
  const scans = t.mock.method(reopened.root, "entries");
  assert.deepEqual(await reopened.questions.locate(asked.id), { entryId: toolEntry.id });
  assert.deepEqual(await reopened.questions.locate(hostOnly.id), {});
  assert.equal(scans.mock.calls.length, 0);

  await assert.rejects(
    reopened.questions.locate(QuestionId.from(999)),
    (error: unknown) => error instanceof ProjectError && error.code === "question_not_found",
  );
});

test("locateQuestion returns {} for missing or non-terminal tool tasks", async (t) => {
  const f = await openTestProject();
  t.after(() => f.close());
  const missingTask = await createRouterQuestion(
    f.project.harness,
    { items: [{ question: "Missing task?" }], taskId: 999_999 as never },
    BACKGROUND_CONTEXT,
  );
  assert.deepEqual(await f.project.questions.locate(missingTask.id), {});
  await assert.rejects(
    f.project.questions.locate(QuestionId.from(500)),
    (error: unknown) => error instanceof ProjectError && error.code === "question_not_found",
  );
});
