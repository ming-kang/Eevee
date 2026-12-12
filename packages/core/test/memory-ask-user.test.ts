import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { type Leaf, sourceOf } from "@eevee/memory";
import { openProject } from "../src/index.ts";
import { createProjectConfigCell } from "./project-config-fixture.ts";

const MODEL_ID = "faux-1";

test("a question asked before a compaction stays asked in the snapshot; the answer is remembered as the user's words and a dismissal picks nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-memory-ask-"));
  const faux = fauxProvider({ models: [{ id: MODEL_ID }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const project = await openProject(new MemoryStorage(), {
    projectId: "memory-ask",
    config: createProjectConfigCell({
      workspaces: [dir],
      modelSlots: { router: { provider: faux.provider.id, modelId: MODEL_ID } },
    }),
    models: () => models,
    contextDirs: { globalDir: join(dir, "no-global") },
    settings: {
      compaction: { enabled: true, keepRecentTokens: 20, reserveTokens: 1000, backgroundTokens: 0 },
    },
    memoryBudget: () => ({ compaction: null, view: { min: 45, max: 75 } }),
    memorySummarizer: () => async (task) => ({ text: `sum(${task.input[0]?.slice(0, 32) ?? ""})` }),
  });
  try {
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("ask_user", {
            questions: [
              {
                question: "Which database?",
                options: [{ label: "SQLite" }, { label: "Postgres" }],
              },
            ],
          }),
          fauxToolCall("ask_user", {
            questions: [
              { question: "Keep the cache?", options: [{ label: "Keep" }, { label: "Drop" }] },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Asked about the database and the cache."),
      fauxAssistantMessage("Noted the answer."),
      fauxAssistantMessage("Noted the dismissal."),
      fauxAssistantMessage("Done."),
    ]);
    await project.router.send("Plan the storage");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    await project.memory.dreamer.sync();
    await project.memory.dreamer.idle();

    const compaction = await project.root.compact(undefined, BACKGROUND_CONTEXT);
    const settled = await project.harness.waitForTask(compaction, BACKGROUND_CONTEXT);
    assert.equal(settled.state.outcome.status, "completed");
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    const snapshot = (await project.memory.store.committedLines(BACKGROUND_CONTEXT)).map(
      ({ line }) => line,
    );
    const asked = snapshot.join("\n");
    assert.match(
      asked,
      /ask_user question: Which database\? \(SQLite \/ Postgres\) \(awaiting the user\)/,
    );
    assert.match(
      asked,
      /ask_user question: Keep the cache\? \(Keep \/ Drop\) \(awaiting the user\)/,
    );
    assert.doesNotMatch(asked, /Answer:/);

    const questions = await project.inbox.list();
    const byQuestion = (text: string) =>
      questions.find((item) => JSON.stringify(item.payload).includes(text));
    const database = byQuestion("Which database?");
    const cache = byQuestion("Keep the cache?");
    assert.ok(database && cache);
    await project.inbox.answer(database.id, { answers: ["SQLite, on local disks only"] });
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    await project.inbox.dismiss(cache.id);
    await project.root.waitForIdle(BACKGROUND_CONTEXT);
    await project.memory.dreamer.sync();
    await project.memory.dreamer.idle();

    const leaves: Leaf[] = [];
    for (let index = 0; index < project.memory.store.leafCount(); index++) {
      const leaf = project.memory.store.leaf(index);
      if (leaf !== undefined) leaves.push(leaf);
    }
    const answered = leaves.find((leaf) => leaf.text.includes("SQLite, on local disks only"));
    assert.ok(answered, leaves.map(sourceOf).join("\n"));
    assert.equal(answered.kind, "user");
    assert.equal(answered.text, "Which database?\nAnswer: SQLite, on local disks only");
    const dismissed = leaves.find((leaf) => leaf.text.startsWith("Dismissed question"));
    assert.ok(dismissed, leaves.map(sourceOf).join("\n"));
    assert.equal(dismissed.kind, "user");
    assert.equal(dismissed.text, `Dismissed question ${cache.id}`);
    assert.equal(
      leaves.some((leaf) => leaf.kind === "user" && /\b(Keep|Drop)\b/.test(leaf.text)),
      false,
      "a dismissed question is not taken as a choice",
    );

    assert.deepEqual(
      (await project.memory.store.committedLines(BACKGROUND_CONTEXT)).map(({ line }) => line),
      snapshot,
      "the injected snapshot never changes after the fact",
    );
  } finally {
    await project.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
