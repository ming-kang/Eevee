import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import {
  createCodingToolsExtension,
  createReadonlyToolsExtension,
} from "../src/extensions/coding-tools/index.ts";
import { createShellPathsExtension } from "../src/extensions/shell-paths/index.ts";
import { createTestHarness } from "./harness.ts";

type ToolResultEntry = {
  toolName?: string;
  isError?: boolean;
  content?: unknown;
  details?: unknown;
};

async function toolResults(conversation: Conversation): Promise<ToolResultEntry[]> {
  const entries = await conversation.entries({}, 100, undefined, BACKGROUND_CONTEXT);
  const results: ToolResultEntry[] = [];
  for (const entry of entries.items) {
    if (entry.kind !== "pi.tool-result") continue;
    const model = (entry as { model?: unknown[] }).model;
    const first = Array.isArray(model) ? (model[0] as ToolResultEntry) : undefined;
    if (first !== undefined) results.push(first);
  }
  return results;
}

function resultText(result: ToolResultEntry): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .map((part) =>
      typeof part === "object" && part !== null && "text" in part
        ? String((part as { text: unknown }).text)
        : "",
    )
    .join("");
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
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const result = (await toolResults(conversation)).find((item) => item.toolName === "codemode");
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

test("codemode store/load persists across calls in a conversation", async () => {
  const th = await createTestHarness({
    extensions: [createCodemodeExtension(), createCodingToolsExtension({ searchTools: true })],
  });
  try {
    const conversation = await th.createConversation();
    const run = async (code: string) => {
      th.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
        fauxAssistantMessage("done"),
      ]);
      const submission = await conversation.submit(
        { type: "input", content: "go" },
        BACKGROUND_CONTEXT,
      );
      await submission.wait(BACKGROUND_CONTEXT);
      const result = (await toolResults(conversation)).find((item) => item.toolName === "codemode");
      assert.ok(result);
      return { isError: result.isError, text: resultText(result) };
    };
    const first = await run(`store("answer", 41); return load("answer") + 1;`);
    assert.equal(first.isError, false);
    assert.equal(scriptValue<number>(first.text), 42);
    const second = await run(`return load("answer");`);
    assert.equal(second.isError, false);
    assert.equal(scriptValue<number>(second.text), 41);
  } finally {
    await th.cleanup();
  }
});

test("codemode interrupts runaway scripts and spills large results", async () => {
  const timeout = await runCodemode("while (true) {}", 1_000);
  assert.equal(timeout.isError, true);
  assert.match(timeout.text, /Script timed out: Execution timed out after 1000 ms/);
  const large = await runCodemode('return "x".repeat(100000)');
  assert.equal(large.isError, false);
  assert.ok(
    Buffer.byteLength(large.text) < 50_000,
    `expected truncated output, got ${Buffer.byteLength(large.text)} bytes`,
  );
  assert.match(large.text, /\[Full output: .+ \(read with offset\/limit\)\]/);
  const path = (large.details as { fullOutputPath?: string }).fullOutputPath;
  assert.ok(path);
  try {
    assert.equal(await readFile(path, "utf8"), "x".repeat(100_000));
  } finally {
    await rm(dirname(path), { recursive: true, force: true });
  }
});

test("harness drives write then read through the coding-tools extension", async () => {
  const th = await createTestHarness({ extensions: [createCodingToolsExtension()] });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("write", { path: "note.txt", content: "roundtrip content" })],
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("finished"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    assert.equal(await readFile(join(th.dir, "note.txt"), "utf8"), "roundtrip content");
    const results = await toolResults(conversation);
    const write = results.find((entry) => entry.toolName === "write");
    const read = results.find((entry) => entry.toolName === "read");
    assert.equal(write?.isError, false);
    assert.equal(read?.isError, false);
    assert.ok(resultText(read ?? {}).includes("roundtrip content"));
  } finally {
    await th.cleanup();
  }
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
    const run = async (target: Conversation, name: string, args: Record<string, string>) => {
      th.faux.setResponses([
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" }),
        fauxAssistantMessage("done"),
      ]);
      const submission = await target.submit({ type: "input", content: name }, BACKGROUND_CONTEXT);
      await submission.wait(BACKGROUND_CONTEXT);
      return (await toolResults(target))[0] ?? {};
    };
    const overwrite = { path: "./existing.txt", content: "updated" };
    const unread = await run(conversation, "write", overwrite);
    assert.equal(unread.isError, true);
    assert.match(resultText(unread), /read.*first/i);
    assert.equal(await readFile(path, "utf8"), "original");
    assert.equal((await run(conversation, "read", { path })).isError, false);
    assert.equal((await run(other, "write", overwrite)).isError, true);
    assert.equal((await run(conversation, "write", overwrite)).isError, false);
    assert.equal(await readFile(path, "utf8"), "updated");

    th.faux.setResponses([fauxAssistantMessage("Summary of the file work.")]);
    const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
    await th.harness.waitForTask(task, BACKGROUND_CONTEXT);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
    assert.ok(
      (await conversation.context(BACKGROUND_CONTEXT)).entries.some(
        (entry) => entry.kind === "pi.compaction",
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

test("bash nonzero exit is an error result that keeps its output", async () => {
  const th = await createTestHarness({ extensions: [createCodingToolsExtension()] });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo out-before-fail && exit 3" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const bash = results.find((entry) => entry.toolName === "bash");
    assert.ok(bash);
    assert.equal(bash.isError, true);
    assert.ok(resultText(bash).includes("out-before-fail"));
  } finally {
    await th.cleanup();
  }
});

test("bash timeout is an error result rather than a multi-hour hang", async () => {
  const th = await createTestHarness({ extensions: [createCodingToolsExtension()] });
  try {
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30", timeout: 1 })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    const started = Date.now();
    await submission.wait(BACKGROUND_CONTEXT);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 20000, `took ${elapsed}ms`);
    const results = await toolResults(conversation);
    const bash = results.find((entry) => entry.toolName === "bash");
    assert.ok(bash);
    assert.equal(bash.isError, true);
  } finally {
    await th.cleanup();
  }
});

test("ls/find/grep run through the readonly-tools extension over the harness", async () => {
  const th = await createTestHarness({ extensions: [createReadonlyToolsExtension()] });
  try {
    await mkdir(join(th.dir, "src"), { recursive: true });
    await writeFile(join(th.dir, "src", "a.ts"), "needle line");
    await writeFile(join(th.dir, ".gitignore"), "ignored.txt\n");
    await writeFile(join(th.dir, "ignored.txt"), "needle hidden");
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("grep", { pattern: "needle" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
    const grep = results.find((entry) => entry.toolName === "grep");
    assert.ok(grep);
    assert.equal(grep.isError, false);
    const text = resultText(grep);
    assert.ok(text.includes("src/a.ts:1: needle line"));
    assert.ok(!text.includes("ignored.txt"));
  } finally {
    await th.cleanup();
  }
});

test("shell-paths beforeTool rewrites MSYS mount paths in harness tool calls", {
  skip: process.platform !== "win32",
}, async () => {
  let th: Awaited<ReturnType<typeof createTestHarness>> | undefined;
  try {
    const probe = await createTestHarness();
    const targetRoot = probe.dir;
    await probe.cleanup();
    th = await createTestHarness({
      extensions: [
        createCodingToolsExtension(),
        createShellPathsExtension({
          readMounts: async () => [
            { point: "/tmp", target: targetRoot },
            { point: "/", target: "C:\\" },
          ],
        }),
      ],
    });
    th.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("write", { path: "/tmp/via-mount/x.txt", content: "mount write" })],
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const written = await readFile(join(targetRoot, "via-mount", "x.txt"), "utf8").catch(
      () => undefined,
    );
    assert.equal(written, "mount write");
    const results = await toolResults(conversation);
    const write = results.find((entry) => entry.toolName === "write");
    assert.equal(write?.isError, false);
  } finally {
    await th?.cleanup();
  }
});

function bashStdout(command: string): Promise<string | undefined> {
  return new Promise((resolvePromise) => {
    execFile("bash.exe", ["-c", command], { timeout: 5000, windowsHide: true }, (error, stdout) => {
      resolvePromise(error ? undefined : stdout.trim());
    });
  });
}

test("shell-paths default mount probe rewrites /tmp using real Git Bash mounts", {
  skip: process.platform !== "win32",
}, async (t) => {
  const windowsTmp = await bashStdout("cygpath -w /tmp");
  if (windowsTmp === undefined || windowsTmp === "") {
    t.skip("bash.exe is unavailable");
    return;
  }
  const name = `eevee-shell-paths-${randomUUID()}`;
  const expectedDir = join(windowsTmp, name);
  const fallbackDir = resolve("/tmp", name);
  const th = await createTestHarness({
    extensions: [createCodingToolsExtension(), createShellPathsExtension()],
  });
  try {
    th.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("write", { path: `/tmp/${name}/x.txt`, content: "real mount write" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const written = await readFile(join(expectedDir, "x.txt"), "utf8").catch(() => undefined);
    assert.equal(written, "real mount write");
  } finally {
    await th.cleanup();
    await rm(expectedDir, { recursive: true, force: true });
    if (fallbackDir !== expectedDir) await rm(fallbackDir, { recursive: true, force: true });
  }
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
    th.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: "pixel.bmp" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("done"),
    ]);
    const conversation = await th.createConversation();
    const submission = await conversation.submit(
      { type: "input", content: "go" },
      BACKGROUND_CONTEXT,
    );
    await submission.wait(BACKGROUND_CONTEXT);
    const results = await toolResults(conversation);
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
