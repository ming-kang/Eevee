import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { PASSIVE_COMPACTION_KIND } from "@eevee/protocol";
import { createCodingToolsExtension } from "../src/extensions/coding-tools/index.ts";
import {
  createTestHarness,
  resultText,
  runTurn,
  type TestHarness,
  textMessage,
  toolMessage,
  withTempDir,
} from "./harness.ts";

async function runFileTool(
  th: TestHarness,
  conversation: Parameters<typeof runTurn>[1],
  name: string,
  args: Record<string, unknown>,
) {
  const results = await runTurn(
    th,
    conversation,
    [toolMessage(name, args), textMessage("done")],
    name,
    { append: true },
  );
  const result = results.find((entry) => entry.toolName === name);
  assert.ok(result);
  return result;
}

test("edit updates the tracked version so a following write does not require re-reading", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "note.txt");
    await writeFile(file, "alpha beta\n");
    const th = await createTestHarness({
      env: new NodeExecutionEnv({ cwd: dir }),
      extensions: [createCodingToolsExtension()],
    });
    try {
      const conversation = await th.createConversation();
      assert.equal((await runFileTool(th, conversation, "read", { path: file })).isError, false);
      assert.equal(
        (
          await runFileTool(th, conversation, "edit", {
            path: file,
            edits: [{ oldText: "alpha", newText: "gamma" }],
          })
        ).isError,
        false,
      );
      const written = await runFileTool(th, conversation, "write", {
        path: file,
        content: "gamma delta\n",
      });
      assert.equal(written.isError, false, resultText(written));
      assert.equal(await readFile(file, "utf8"), "gamma delta\n");

      await writeFile(file, "external change\n");
      const stale = await runFileTool(th, conversation, "write", {
        path: file,
        content: "blind overwrite\n",
      });
      assert.equal(stale.isError, true);
      assert.match(resultText(stale), /changed since your read/);
    } finally {
      await th.cleanup();
    }
  });
});

test("read-before-write versions survive a Harness restart with a fresh guard instance", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "persist.txt");
    await writeFile(file, "before restart\n");
    const env = new NodeExecutionEnv({ cwd: dir });
    const storagePath = join(dir, "session.sqlite");
    const th1 = await createTestHarness({
      env,
      storage: await openNodeSqliteStorage(storagePath),
      extensions: [createCodingToolsExtension()],
    });
    let conversationId: Parameters<typeof th1.harness.conversation>[0];
    try {
      const conversation = await th1.createConversation();
      conversationId = conversation.id;
      assert.equal((await runFileTool(th1, conversation, "read", { path: file })).isError, false);
    } finally {
      await th1.cleanup();
    }

    const th2 = await createTestHarness({
      env,
      storage: await openNodeSqliteStorage(storagePath),
      extensions: [createCodingToolsExtension()],
    });
    try {
      const conversation = await th2.harness.conversation(conversationId, BACKGROUND_CONTEXT);
      assert.ok(conversation);
      const written = await runFileTool(th2, conversation, "write", {
        path: file,
        content: "after restart\n",
      });
      assert.equal(written.isError, false, resultText(written));
      assert.equal(await readFile(file, "utf8"), "after restart\n");
    } finally {
      await th2.cleanup();
    }
  });
});

test("write still requires read and rejects edits bypassing nothing else on grep", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "guard.txt");
    await writeFile(file, "secret\n");
    const th = await createTestHarness({
      env: new NodeExecutionEnv({ cwd: dir }),
      extensions: [createCodingToolsExtension({ searchTools: true })],
    });
    try {
      const conversation = await th.createConversation();
      const unread = await runFileTool(th, conversation, "write", {
        path: file,
        content: "overwrite\n",
      });
      assert.equal(unread.isError, true);
      assert.match(resultText(unread), /read.*first/i);
      const grep = await runFileTool(th, conversation, "grep", { pattern: "secret" });
      assert.equal(grep.isError, false);
      assert.equal(await readFile(file, "utf8"), "secret\n");
    } finally {
      await th.cleanup();
    }
  });
});

test("passive compaction requires a fresh read before overwriting an existing file", async (t) => {
  const th = await createTestHarness({ extensions: [createCodingToolsExtension()] });
  t.after(() => th.cleanup());
  const conversation = await th.createConversation();
  const path = join(th.dir, "note.txt");
  await writeFile(path, "original");
  assert.equal((await runFileTool(th, conversation, "read", { path })).isError, false);
  const kept = (await conversation.context(BACKGROUND_CONTEXT)).entries.at(-1);
  assert.ok(kept);
  await conversation.submit(
    {
      type: "write",
      entry: {
        kind: PASSIVE_COMPACTION_KIND,
        head: kept.id,
        model: [
          { role: "user", content: "<summary>Read note.txt</summary>", timestamp: Date.now() },
        ],
      },
    },
    BACKGROUND_CONTEXT,
  );
  const overwrite = () => runFileTool(th, conversation, "write", { path, content: "updated" });
  const stale = await overwrite();
  assert.equal(stale.isError, true);
  assert.match(resultText(stale), /read.*first/i);
  assert.equal(await readFile(path, "utf8"), "original");
  assert.equal((await runFileTool(th, conversation, "read", { path })).isError, false);
  assert.equal((await overwrite()).isError, false);
  assert.equal(await readFile(path, "utf8"), "updated");
});

test("reading again after reset records a version valid in the new context", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "after-reset.txt");
    await writeFile(file, "v1\n");
    const th = await createTestHarness({
      env: new NodeExecutionEnv({ cwd: dir }),
      extensions: [createCodingToolsExtension()],
    });
    try {
      const conversation = await th.createConversation();
      assert.equal((await runFileTool(th, conversation, "read", { path: file })).isError, false);
      await conversation.reset(undefined, BACKGROUND_CONTEXT);
      assert.equal((await runFileTool(th, conversation, "read", { path: file })).isError, false);
      const written = await runFileTool(th, conversation, "write", { path: file, content: "v2\n" });
      assert.equal(written.isError, false, resultText(written));
      assert.equal(await readFile(file, "utf8"), "v2\n");
    } finally {
      await th.cleanup();
    }
  });
});
