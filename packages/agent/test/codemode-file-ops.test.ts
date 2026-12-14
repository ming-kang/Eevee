import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { getToolPromptMeta } from "../src/context/tool-meta.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createCodingToolsExtension } from "../src/extensions/coding-tools/index.ts";
import { recordedFileOps } from "../src/shared/file-ops.ts";
import { createTestHarness, resultText, runTurn, textMessage, toolMessage } from "./harness.ts";

test("recording file operations preserves Code Mode guidance", () => {
  const tool = createCodemodeExtension().tools?.find((tool) => tool.name === "codemode");
  assert.ok(tool);
  assert.ok(getToolPromptMeta(tool)?.promptGuidelines?.length);
});

test("codemode records real successful file paths despite previews, failures, and script errors", async () => {
  const th = await createTestHarness({
    extensions: [createCodemodeExtension(), createCodingToolsExtension()],
  });
  try {
    await writeFile(join(th.dir, "seed.txt"), "before");
    const conversation = await th.createConversation();
    const longPath = `${"a".repeat(180)}/${"b".repeat(50)}.txt`;
    const code = `
      await tools.write({ path: ${JSON.stringify(longPath)}, content: "sensitive body" });
      await tools.read({ path: "seed.txt" });
      await tools.edit({ path: "seed.txt", edits: [{ oldText: "before", newText: "after" }] });
      try { await tools.read({ path: "missing.txt" }); } catch {}
      throw new Error("after successful writes");
    `;
    const results = await runTurn(th, conversation, [
      toolMessage("codemode", { code }),
      textMessage("done"),
    ]);
    const result = results.find((entry) => entry.toolName === "codemode");
    assert.ok(result);
    assert.equal(result.isError, true);
    assert.match(resultText(result), /after successful writes/);
    assert.equal(await readFile(join(th.dir, longPath), "utf8"), "sensitive body");
    assert.equal(await readFile(join(th.dir, "seed.txt"), "utf8"), "after");

    const details = result.details as {
      calls?: { name: string; args: string; status: string }[];
    };
    assert.equal(details.calls?.length, 4);
    const writeCall = details.calls?.find((call) => call.name === "write");
    assert.ok(writeCall);
    assert.equal(writeCall.args.includes(longPath), false);
    assert.match(writeCall.args, /\.\.\.$/);
    assert.deepEqual(recordedFileOps(result.details), [
      { name: "write", path: longPath },
      { name: "read", path: "seed.txt" },
      { name: "edit", path: "seed.txt" },
    ]);
    assert.equal(JSON.stringify(recordedFileOps(result.details)).includes("sensitive body"), false);
  } finally {
    await th.cleanup();
  }
});

test("codemode keeps file operations isolated per outer call", async () => {
  const th = await createTestHarness({
    extensions: [createCodemodeExtension(), createCodingToolsExtension()],
  });
  try {
    const conversation = await th.createConversation();
    const results = await runTurn(th, conversation, [
      fauxAssistantMessage(
        [
          fauxToolCall(
            "codemode",
            { code: 'await tools.write({ path: "first.txt", content: "first" });' },
            { id: "first" },
          ),
          fauxToolCall(
            "codemode",
            { code: 'await tools.write({ path: "second.txt", content: "second" });' },
            { id: "second" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      textMessage("done"),
    ]);
    const operations = new Map(
      results
        .filter((entry) => entry.toolName === "codemode")
        .map((entry) => [
          (entry as { toolCallId: string }).toolCallId,
          recordedFileOps(entry.details),
        ]),
    );
    assert.deepEqual(operations.get("first"), [{ name: "write", path: "first.txt" }]);
    assert.deepEqual(operations.get("second"), [{ name: "write", path: "second.txt" }]);
  } finally {
    await th.cleanup();
  }
});

test("recordedFileOps parses only minimal valid operations", () => {
  assert.deepEqual(recordedFileOps(undefined), []);
  assert.deepEqual(recordedFileOps({ calls: [] }), []);
  assert.deepEqual(
    recordedFileOps({
      fileOps: [
        { name: "read", path: "a.txt", content: "not retained" },
        { name: "bash", path: "b.txt" },
        { name: "write", path: "" },
        { name: "edit", path: 3 },
        null,
        { name: "write", path: "c.txt" },
      ],
    }),
    [
      { name: "read", path: "a.txt" },
      { name: "write", path: "c.txt" },
    ],
  );
});
