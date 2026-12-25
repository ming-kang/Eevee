import assert from "node:assert/strict";
import { readFile, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { createCodingToolsExtension } from "../src/extensions/coding-tools/index.ts";
import { createManagedExecutionEnv } from "../src/shell/index.ts";
import {
  createTestHarness,
  resultText,
  runTurn,
  type TestHarness,
  textMessage,
  toolMessage,
  withTempDir,
} from "./harness.ts";

function fileTools(th: TestHarness) {
  return async (
    target: Parameters<typeof runTurn>[1],
    name: string,
    args: Record<string, unknown>,
  ) => {
    const results = await runTurn(
      th,
      target,
      [toolMessage(name, args), textMessage("done")],
      name,
      {
        append: true,
      },
    );
    const result = results.find((entry) => entry.toolName === name);
    assert.ok(result);
    return result;
  };
}

function scriptValue<T>(text: string): T {
  const marker = "\nOutput:\n";
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `expected a codemode Output section in: ${text.slice(0, 200)}`);
  return JSON.parse(text.slice(start + marker.length).trim()) as T;
}

async function runCodemode(code: string, timeoutMs?: number) {
  const th = await createTestHarness({
    extensions: [
      createCodemodeExtension({ timeoutMs }),
      createCodingToolsExtension({ searchTools: true }),
    ],
  });
  try {
    await writeFile(join(th.dir, "wave.txt"), "needle");
    const conversation = await th.createConversation();
    const results = await runTurn(th, conversation, [
      toolMessage("codemode", { code }),
      textMessage("done"),
    ]);
    const result = results.find((item) => item.toolName === "codemode");
    assert.ok(result);
    return { isError: result.isError, text: resultText(result), details: result.details };
  } finally {
    await th.cleanup();
  }
}

test("codemode runs structured tool calls with Promise.allSettled and reports errors", async () => {
  const { isError, text, details } = await runCodemode(`
    const [read, find, missing] = await Promise.allSettled([
      tools.read({ path: "wave.txt" }),
      tools.find({ pattern: "*.txt" }),
      tools.read({ path: "missing.txt" }),
    ]);
    return {
      readStatus: read.status,
      read: read.status === "fulfilled" ? read.value : undefined,
      find: find.status === "fulfilled" ? find.value : undefined,
      missingStatus: missing.status,
      missingReason:
        missing.status === "rejected" ? String(missing.reason?.message ?? missing.reason) : undefined,
    };
  `);
  assert.equal(isError, false);
  const value = scriptValue<{
    readStatus: string;
    read: string;
    find: { paths: string[] };
    missingStatus: string;
    missingReason: string;
  }>(text);
  assert.equal(value.readStatus, "fulfilled");
  assert.equal(value.read, "needle");
  assert.deepEqual(value.find.paths, ["wave.txt"]);
  assert.equal(value.missingStatus, "rejected");
  assert.match(value.missingReason, /missing\.txt/);
  const calls = (details as { calls?: { name: string; status: string }[] }).calls ?? [];
  assert.deepEqual(
    calls.map((call) => `${call.name}:${call.status}`),
    ["read:ok", "find:ok", "read:error"],
  );
  const failure = await runCodemode('throw new Error("script failure")');
  assert.equal(failure.isError, true);
  assert.match(failure.text, /Script failed/);
  assert.match(failure.text, /script failure/);
});

test("codemode resolves schema-less tools to text and discovers APIs with api()", async () => {
  const written = await runCodemode(`
    const text = await tools.write({ path: "made.txt", content: "hello" });
    return { text, readBack: await tools.read({ path: "made.txt" }) };
  `);
  assert.equal(written.isError, false);
  const writtenValue = scriptValue<{ text: string; readBack: string }>(written.text);
  assert.match(writtenValue.text, /Successfully wrote to made\.txt/);
  assert.equal(writtenValue.readBack, "hello");

  const discovered = await runCodemode(`
    return {
      byName: await api("find"),
      searched: await api({ query: "search file contents" }),
    };
  `);
  assert.equal(discovered.isError, false);
  const apiValue = scriptValue<{ byName: string; searched: string }>(discovered.text);
  assert.match(apiValue.byName, /tools\.find\(args: \{ pattern:/);
  assert.match(apiValue.searched, /tools\.grep\(/);
});

test("a direct call to a script-only tool explains how to call it through codemode", async (t) => {
  const codemode = createCodemodeExtension();
  const th = await createTestHarness({
    extensions: [codemode, createCodingToolsExtension({ searchTools: true })],
  });
  t.after(() => th.cleanup());
  const conversation = await th.createConversation({ modelTools: codemode.tools });
  const [result] = await runTurn(th, conversation, [
    toolMessage("find", { pattern: "*.txt" }),
    textMessage("done"),
  ]);
  assert.equal(result?.isError, true);
  assert.match(resultText(result), /await tools\.find\(args\)/);
});

test("codemode store/load persists across calls in a conversation", async () => {
  const th = await createTestHarness({
    extensions: [createCodemodeExtension(), createCodingToolsExtension({ searchTools: true })],
  });
  try {
    const conversation = await th.createConversation();
    const run = async (code: string) => {
      const results = await runTurn(
        th,
        conversation,
        [toolMessage("codemode", { code }), textMessage("done")],
        "go",
        { append: true },
      );
      const result = results.find((item) => item.toolName === "codemode");
      assert.ok(result);
      return { isError: result.isError, text: resultText(result) };
    };
    assert.equal(
      scriptValue<number>((await run(`store("answer", 41); return load("answer") + 1;`)).text),
      42,
    );
    const second = await run(`return load("answer");`);
    assert.equal(second.isError, false);
    assert.equal(scriptValue<number>(second.text), 41);
  } finally {
    await th.cleanup();
  }
});

test("codemode interrupts runaway scripts and keeps a full copy of truncated results", async (t) => {
  const timeout = await runCodemode("while (true) {}", 100);
  assert.equal(timeout.isError, true);
  assert.match(timeout.text, /Script timed out: Execution timed out after \d+ ms/);
  const large = await runCodemode('return "x".repeat(100000)');
  assert.equal(large.isError, false);
  const path = (large.details as { fullOutputPath?: string }).fullOutputPath;
  assert.ok(path);
  t.after(() => unlink(path));
  assert.equal(await readFile(path, "utf8"), "x".repeat(100_000));
  assert.ok(
    Buffer.byteLength(large.text) < 50_000,
    `expected truncated output, got ${Buffer.byteLength(large.text)} bytes`,
  );
  assert.match(large.text, /\[Full output: .+ \(read with offset\/limit\)\]/);
});

test("write requires a successful read of existing files in the current context", async () => {
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension()],
    settings: { compaction: { enabled: true, keepRecentTokens: 10, backgroundTokens: 0 } },
  });
  try {
    const path = join(th.dir, "existing.txt");
    await writeFile(path, "original");
    const conversation = await th.createConversation();
    const other = await th.createConversation();
    const run = fileTools(th);
    const overwrite = { path: "./existing.txt", content: "updated" };
    const unread = await run(conversation, "write", overwrite);
    assert.equal(unread.isError, true);
    assert.match(resultText(unread), /read.*first/i);
    assert.equal(await readFile(path, "utf8"), "original");
    assert.equal((await run(conversation, "read", { path })).isError, false);
    assert.equal((await run(other, "write", overwrite)).isError, true);
    assert.equal((await run(conversation, "write", overwrite)).isError, false);
    assert.equal(await readFile(path, "utf8"), "updated");

    th.faux.setResponses([textMessage("Summary of the file work.")]);
    const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
    await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(
      (await conversation.context(BACKGROUND_CONTEXT)).entries.some(
        (e) => e.kind === "pi.compaction",
      ),
    );
    assert.equal((await run(conversation, "write", overwrite)).isError, true);
    assert.equal((await run(conversation, "read", { path })).isError, false);
    await conversation.reset(undefined, BACKGROUND_CONTEXT);
    assert.equal((await run(conversation, "write", overwrite)).isError, true);
  } finally {
    await th.cleanup();
  }
});

test("write can revise a file it created unless something else changed it", async (t) => {
  const th = await createTestHarness({ extensions: [createCodingToolsExtension()] });
  t.after(() => th.cleanup());
  const conversation = await th.createConversation();
  const run = fileTools(th);
  const path = join(th.dir, "draft.txt");
  const draft = (content: string) => run(conversation, "write", { path: "draft.txt", content });
  assert.equal((await draft("first")).isError, false);
  assert.equal((await draft("second")).isError, false);
  assert.equal(await readFile(path, "utf8"), "second");
  await writeFile(path, "edited elsewhere");
  assert.match(resultText(await draft("third")), /changed since/);
  assert.equal(await readFile(path, "utf8"), "edited elsewhere");
});

test("file tools share shell mounts and drive aliases with the write guard", {
  skip: process.platform !== "win32",
}, async () => {
  await withTempDir(async (dir) => {
    const env = createManagedExecutionEnv({
      cwd: dir,
      readMounts: async () => [{ point: "/tmp", target: dir }],
    });
    const th = await createTestHarness({
      env,
      extensions: [createCodingToolsExtension({ searchTools: true })],
    });
    try {
      const path = join(dir, "example file.txt");
      await writeFile(path, "mount input");
      const posixPath = path.replaceAll("\\", "/");
      const alias = `${posixPath[0]?.toLowerCase()}${posixPath.slice(2)}`;
      const results = await runTurn(th, await th.createConversation(), [
        toolMessage("read", { path: "/tmp/example file.txt" }),
        toolMessage("write", { path: `/mnt/${alias}`, content: "mount output" }),
        toolMessage("read", { path: `/cygdrive/${alias}` }),
        toolMessage("ls", { path: "/tmp" }),
        textMessage("done"),
      ]);
      assert.equal(results.length, 4);
      assert.ok(results.every((item) => !item.isError));
      const [listed, aliased, , input] = results;
      assert.ok(listed && aliased && input);
      assert.match(resultText(input), /mount input/);
      assert.match(resultText(aliased), /mount output/);
      assert.match(resultText(listed), /example file/);
      assert.equal(await readFile(path, "utf8"), "mount output");
    } finally {
      await th.cleanup();
      await env.cleanup(BACKGROUND_CONTEXT);
    }
  });
});

function bmpBytes(width: number, height: number): Buffer {
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const dataSize = rowSize * height;
  const fileSize = 54 + dataSize;
  const bmp = Buffer.alloc(fileSize);
  bmp.write("BM", 0);
  bmp.writeUInt32LE(fileSize, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  bmp.writeUInt32LE(dataSize, 34);
  for (let i = 54; i < fileSize; i += 3) {
    bmp[i] = 30;
    bmp[i + 1] = 120;
    bmp[i + 2] = 200;
  }
  return bmp;
}

test("read prepares images through Photon when reading a BMP", async () => {
  const th = await createTestHarness({ extensions: [createCodingToolsExtension()] });
  try {
    await writeFile(join(th.dir, "pixel.bmp"), bmpBytes(4, 4));
    const conversation = await th.createConversation();
    const results = await runTurn(th, conversation, [
      toolMessage("read", { path: "pixel.bmp" }),
      textMessage("done"),
    ]);
    const read = results.find((entry) => entry.toolName === "read");
    assert.ok(read);
    assert.equal(read.isError, false);
    const serialized = JSON.stringify(read.content);
    assert.ok(
      serialized.includes("image/png"),
      `expected a converted PNG image part, got: ${serialized.slice(0, 200)}`,
    );
  } finally {
    await th.cleanup();
  }
});

test("a stale whole-file write conflicts even when size and mtime match; targeted edits still merge", async () => {
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createCodemodeExtension()],
  });
  try {
    const a = await th.createConversation();
    const b = await th.createConversation();
    const run = fileTools(th);
    const path = join(th.dir, "shared.ini");
    const stamp = new Date("2024-01-01T00:00:00Z");
    await writeFile(path, "layout=wide\ncolor=blue\n");
    await utimes(path, stamp, stamp);
    assert.equal(
      (await run(a, "read", { path: "./shared.ini", offset: 2, limit: 1 })).isError,
      false,
    );
    assert.equal(
      (await run(b, "edit", { path, edits: [{ oldText: "layout=wide", newText: "layout=slim" }] }))
        .isError,
      false,
    );
    await utimes(path, stamp, stamp);
    const stale = await run(a, "write", { path, content: "layout=wide\ncolor=green\n" });
    assert.equal(stale.isError, true);
    assert.match(resultText(stale), /changed.*read.*merge/i);
    assert.equal(await readFile(path, "utf8"), "layout=slim\ncolor=blue\n");
    assert.equal(
      (await run(a, "edit", { path, edits: [{ oldText: "color=blue", newText: "color=green" }] }))
        .isError,
      false,
    );
    assert.equal(await readFile(path, "utf8"), "layout=slim\ncolor=green\n");
    assert.equal(
      (await run(a, "codemode", { code: 'return await tools.read({ path: "shared.ini" });' }))
        .isError,
      false,
    );
    const merged = "layout=slim\ncolor=red\n";
    assert.equal((await run(a, "write", { path, content: merged })).isError, false);
    assert.equal((await run(a, "write", { path, content: `${merged}saved=yes\n` })).isError, false);
    await unlink(path);
    const missing = await run(a, "write", { path, content: merged });
    assert.equal(missing.isError, true);
    await assert.rejects(readFile(path), { code: "ENOENT" });
  } finally {
    await th.cleanup();
  }
});

test("concurrent whole-file writes based on one revision have one winner", async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, "target.txt");
    await writeFile(path, "initial");
    const workers = await Promise.all(
      ["one", "two"].map(async (content) => {
        const th = await createTestHarness({
          cwd: dir,
          extensions: [createCodingToolsExtension()],
        });
        const conversation = await th.createConversation();
        const run = fileTools(th);
        return {
          th,
          content,
          read: () => run(conversation, "read", { path }),
          write: () => run(conversation, "write", { path, content }),
        };
      }),
    );
    try {
      const reads = await Promise.all(workers.map((w) => w.read()));
      assert.ok(reads.every((r) => r.isError === false));
      const writes = await Promise.all(workers.map((w) => w.write()));
      assert.equal(writes.filter((w) => w.isError === false).length, 1);
      const winner = writes.findIndex((w) => w.isError === false);
      assert.equal(await readFile(path, "utf8"), workers[winner]?.content);
      const loser = writes.find((w) => w.isError);
      assert.ok(loser);
      assert.match(resultText(loser), /changed.*read.*merge/i);
    } finally {
      await Promise.all(workers.map((w) => w.th.cleanup()));
    }
  });
});
