import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolDiagnostic, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { parseGrepToolDetails } from "@eevee/protocol";
import {
  createCodingToolsExtension,
  createReadonlyToolsExtension,
  findTool,
  grepTool,
  lsTool,
} from "../src/extensions/coding-tools/index.ts";
import { matchGlob, walkFiles } from "../src/extensions/coding-tools/listings.ts";
import { createHarnessFixture, type HarnessFixture } from "./harness.ts";

function apiFor(env: NodeExecutionEnv): ToolExecutionApi {
  return { env } as unknown as ToolExecutionApi;
}

function outputText(result: unknown): string {
  const output = (result as { output?: { type: string; text?: string }[] }).output;
  assert.ok(Array.isArray(output));
  return output.map((part) => part.text ?? "").join("");
}

async function withEnv(
  fn: (env: NodeExecutionEnv, fixture: HarnessFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createHarnessFixture();
  try {
    await fn(fixture.env, fixture);
  } finally {
    await fixture.cleanup();
  }
}

async function put(env: NodeExecutionEnv, rel: string, content = ""): Promise<void> {
  await mkdir(join(env.cwd, dirname(rel)), { recursive: true });
  await writeFile(join(env.cwd, rel), content);
}

test("concurrent edits to one file serialize by normalized path while other files proceed", async () => {
  await withEnv(async (env) => {
    const edit = (createCodingToolsExtension().tools ?? []).find((tool) => tool.name === "edit");
    assert.ok(edit);
    const targetPath = join(env.cwd, "target.txt");
    const differentPath = join(env.cwd, "different.txt");
    await writeFile(targetPath, "alpha\nbeta\n");
    await writeFile(differentPath, "gamma\n");
    const gate = Promise.withResolvers<void>();
    const firstWrite = Promise.withResolvers<void>();
    const secondCanonical = Promise.withResolvers<void>();
    let writes = 0;
    let targetReads = 0;
    let targetCanonicals = 0;
    const gated = new Proxy(env, {
      get(targetEnv, key) {
        if (key === "writeFile") {
          return async (...args: Parameters<NodeExecutionEnv["writeFile"]>) => {
            writes += 1;
            if (writes === 1) {
              firstWrite.resolve();
              await gate.promise;
            }
            return targetEnv.writeFile(...args);
          };
        }
        if (key === "readTextFile") {
          return async (...args: Parameters<NodeExecutionEnv["readTextFile"]>) => {
            if (args[0].endsWith("target.txt")) targetReads += 1;
            return targetEnv.readTextFile(...args);
          };
        }
        if (key === "canonicalPath") {
          return async (...args: Parameters<NodeExecutionEnv["canonicalPath"]>) => {
            const result = await targetEnv.canonicalPath(...args);
            if (args[0].endsWith("target.txt")) {
              targetCanonicals += 1;
              if (targetCanonicals === 2) secondCanonical.resolve();
            }
            return result;
          };
        }
        const value = Reflect.get(targetEnv, key, targetEnv);
        return typeof value === "function" ? value.bind(targetEnv) : value;
      },
    }) as unknown as NodeExecutionEnv;
    const call = (path: string, edits: { oldText: string; newText: string }[]) =>
      edit.execute({ path, edits }, apiFor(gated), BACKGROUND_CONTEXT);
    const first = call("target.txt", [{ oldText: "alpha", newText: "ALPHA" }]);
    await firstWrite.promise;
    const second = call("folder/../target.txt", [{ oldText: "beta", newText: "BETA" }]);
    await secondCanonical.promise;
    await call("different.txt", [{ oldText: "gamma", newText: "GAMMA" }]);
    assert.equal(targetReads, 1);
    gate.resolve();
    await Promise.all([first, second]);
    assert.equal(await readFile(targetPath, "utf8"), "ALPHA\nBETA\n");
    assert.equal(await readFile(differentPath, "utf8"), "GAMMA\n");
    await assert.rejects(call("target.txt", [{ oldText: "missing", newText: "x" }]));
    await call("target.txt", [{ oldText: "BETA", newText: "BETA2" }]);
    assert.equal(await readFile(targetPath, "utf8"), "ALPHA\nBETA2\n");
  });
});

test("native searches and a non-local execution environment agree on matches and ignored paths", async () => {
  await withEnv(async (env) => {
    await put(env, "visible.txt", "needle\n");
    await put(env, "ignored.txt", "needle\n");
    await put(env, ".gitignore", "ignored.txt\n");
    const simulatedRemote = new Proxy(env, {
      getPrototypeOf: () => Object.prototype,
      get(target, key) {
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    for (const search of [
      (api: ToolExecutionApi) => findTool.execute({ pattern: "*.txt" }, api, BACKGROUND_CONTEXT),
      (api: ToolExecutionApi) => grepTool.execute({ pattern: "needle" }, api, BACKGROUND_CONTEXT),
    ]) {
      const local = outputText(await search(apiFor(env)));
      assert.match(local, /visible\.txt/);
      assert.doesNotMatch(local, /ignored\.txt/);
      assert.equal(outputText(await search(apiFor(simulatedRemote))), local);
    }
    const aborted = withAbortSignal(
      AbortSignal.abort(new Error("search cancelled")),
      BACKGROUND_CONTEXT,
    );
    await assert.rejects(
      grepTool.execute({ pattern: "needle" }, apiFor(env), aborted),
      /search cancelled/,
    );
    await assert.rejects(
      findTool.execute({ pattern: "*.txt" }, apiFor(env), aborted),
      /search cancelled/,
    );
  });
});

test("ls lists entries sorted case-insensitively with suffixes, marks empty dirs, and honors the entry limit", async () => {
  await withEnv(async (env) => {
    await put(env, "beta.txt", "x");
    await put(env, "Alpha.txt", "x");
    await mkdir(join(env.cwd, "middle"));
    await mkdir(join(env.cwd, "empty"));
    const result = await lsTool.execute({}, apiFor(env), BACKGROUND_CONTEXT);
    assert.deepEqual(outputText(result).split("\n"), [
      "Alpha.txt",
      "beta.txt",
      "empty/",
      "middle/",
    ]);
    assert.equal(
      (result as { structuredOutput?: { entries: string[] } }).structuredOutput?.entries.length,
      4,
    );
    assert.ok(
      outputText(await lsTool.execute({ path: "empty" }, apiFor(env), BACKGROUND_CONTEXT)).includes(
        "(empty directory)",
      ),
    );
    const limited = await lsTool.execute({ limit: 1 }, apiFor(env), BACKGROUND_CONTEXT);
    assert.ok(outputText(limited).includes("1 entries limit reached. Use limit=2 for more"));
    assert.equal(
      (limited as { structuredOutput?: { entryLimitReached?: number } }).structuredOutput
        ?.entryLimitReached,
      1,
    );
  });
});

test("matchGlob matches basenames, full paths, and ** zero-directory crossings", () => {
  for (const [pattern, path, expected] of [
    ["*.ts", "src/a.ts", true],
    ["*.ts", "src/a.js", false],
    ["src/**/*.ts", "src/deep/x.test.ts", true],
    ["src/**/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/deep/a.ts", false],
    ["./src/a.ts", "src/a.ts", true],
  ] as const) {
    assert.equal(matchGlob(pattern, path), expected, `${pattern} vs ${path}`);
  }
});

test("find and walkFiles respect .gitignore basename, directory, and nested negation rules", async () => {
  await withEnv(async (env) => {
    await put(env, ".gitignore", "ignored-dir/\nsecret.txt\n");
    await put(env, "src/a.ts");
    await put(env, "src/deep/b.ts");
    await put(env, "src/c.js");
    await put(env, "secret.txt");
    await put(env, "ignored-dir/d.ts");
    const text = outputText(
      await findTool.execute({ pattern: "*.ts" }, apiFor(env), BACKGROUND_CONTEXT),
    );
    assert.ok(text.includes("src/a.ts") && text.includes("src/deep/b.ts"));
    assert.ok(!text.includes("c.js") && !text.includes("ignored-dir"));
    assert.ok(
      outputText(
        await findTool.execute({ pattern: "secret.txt" }, apiFor(env), BACKGROUND_CONTEXT),
      ).includes("No files found"),
    );
  });

  await withEnv(async (env) => {
    await put(env, ".gitignore", "dist/\nnode_modules/\n");
    await put(env, "dist/bundle.js");
    await put(env, "node_modules/pkg/index.js");
    await put(env, "visible.txt");
    const listing = await walkFiles(env, ".", BACKGROUND_CONTEXT);
    assert.equal(listing.ok, true);
    if (listing.ok) {
      assert.deepEqual(listing.entries.map((e) => e.path).sort(), [".gitignore", "visible.txt"]);
    }
  });

  await withEnv(async (env) => {
    await put(env, ".gitignore", "*.log\n");
    await put(env, "sub/.gitignore", "!keep.log\n");
    await put(env, "root.log");
    await put(env, "sub/keep.log");
    await put(env, "sub/drop.log");
    const text = outputText(
      await findTool.execute({ pattern: "*.log" }, apiFor(env), BACKGROUND_CONTEXT),
    );
    assert.ok(!text.includes("root.log"));
    assert.ok(text.includes("sub/keep.log"));
    assert.ok(!text.includes("drop.log"));
  });
});

test("grep finds regex and literal matches with context, glob filters, limits, and gitignore", async () => {
  await withEnv(async (env) => {
    await put(env, "src/a.ts", "const alpha = 1;\nconst beta = 2;");
    await put(env, "src/b.md", "alpha in markdown");
    await put(env, "f.txt", "before\nALPHA here\nafter\nfar");
    await put(env, "hits.txt", "hit\nhit\nhit\nhit");
    await put(env, ".gitignore", "ignored/\n");
    await put(env, "ignored/x.ts", "needle");
    await put(env, "y.ts", "needle");

    const basic = outputText(
      await grepTool.execute({ pattern: "alpha", path: "src" }, apiFor(env), BACKGROUND_CONTEXT),
    );
    assert.ok(basic.includes("a.ts:1: const alpha = 1;"));
    assert.ok(basic.includes("b.md:1: alpha in markdown"));
    const filtered = outputText(
      await grepTool.execute(
        { pattern: "alpha", path: "src", glob: "*.ts" },
        apiFor(env),
        BACKGROUND_CONTEXT,
      ),
    );
    assert.ok(filtered.includes("a.ts:1:") && !filtered.includes("b.md"));

    const literal = outputText(
      await grepTool.execute(
        { pattern: "alpha here", literal: true, ignoreCase: true },
        apiFor(env),
        BACKGROUND_CONTEXT,
      ),
    );
    assert.ok(literal.includes("f.txt:2: ALPHA here"));
    const withContext = outputText(
      await grepTool.execute({ pattern: "ALPHA", context: 1 }, apiFor(env), BACKGROUND_CONTEXT),
    );
    assert.ok(withContext.includes("f.txt-1- before"));
    assert.ok(withContext.includes("f.txt:2: ALPHA here"));
    assert.ok(withContext.includes("f.txt-3- after"));
    assert.ok(!withContext.includes("far"));

    const limited = outputText(
      await grepTool.execute({ pattern: "hit", limit: 2 }, apiFor(env), BACKGROUND_CONTEXT),
    );
    assert.ok(limited.includes("2 matches limit reached"));
    assert.equal((limited.match(/hits\.txt:\d+:/g) ?? []).length, 2);

    const needle = outputText(
      await grepTool.execute({ pattern: "needle" }, apiFor(env), BACKGROUND_CONTEXT),
    );
    assert.ok(needle.includes("y.ts:1: needle"));
    assert.ok(!needle.includes("ignored"));
  });
});

test("extension compositions expose expected tools, opt-ins, and replay safety", () => {
  const names = (tools: readonly { name: string }[] | undefined) =>
    (tools ?? []).map((t) => t.name).sort();
  const readonly = createReadonlyToolsExtension();
  assert.equal(readonly.name, "eevee.readonly-tools");
  assert.deepEqual(names(readonly.tools), ["find", "grep", "ls", "read"]);
  const coding = createCodingToolsExtension();
  assert.equal(coding.name, "eevee.coding-tools");
  assert.deepEqual(names(coding.tools), ["bash", "edit", "read", "write"]);
  assert.deepEqual(names(createCodingToolsExtension({ powerShell: true }).tools), [
    "bash",
    "edit",
    "powershell",
    "read",
    "write",
  ]);
  assert.deepEqual(names(createCodingToolsExtension({ searchTools: true }).tools), [
    "bash",
    "edit",
    "find",
    "grep",
    "ls",
    "read",
    "write",
  ]);
  for (const tool of [lsTool, findTool, grepTool]) assert.equal(tool.replay, "safe");
});

test("ls, find, and grep emit native diagnostics for notices and errors and report per-tool limits", async () => {
  const diagnosticsOf = (result: unknown): readonly ToolDiagnostic[] | undefined =>
    (result as { diagnostics?: readonly ToolDiagnostic[] }).diagnostics;
  await withEnv(async (env) => {
    const lsErr = await lsTool.execute({ path: "does-not-exist" }, apiFor(env), BACKGROUND_CONTEXT);
    assert.equal((lsErr as { isError?: boolean }).isError, true);
    assert.ok(diagnosticsOf(lsErr)?.some((d) => d.severity === "error"));

    await put(env, "a.txt", "hit\nhit\nhit\n");
    await put(env, "b.txt", `${"z".repeat(600)} needle\n`);

    const lsClean = await lsTool.execute({}, apiFor(env), BACKGROUND_CONTEXT);
    assert.equal(diagnosticsOf(lsClean), undefined);
    const lsLimited = await lsTool.execute({ limit: 1 }, apiFor(env), BACKGROUND_CONTEXT);
    assert.ok(
      diagnosticsOf(lsLimited)?.some((d) => d.severity === "info" && d.code === "entry_limit"),
    );
    assert.ok(outputText(lsLimited).includes("1 entries limit reached"));

    const findErr = await findTool.execute(
      { pattern: "*.txt", path: "missing-dir" },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.equal((findErr as { isError?: boolean }).isError, true);
    assert.ok(diagnosticsOf(findErr)?.some((d) => d.severity === "error"));
    const findLimited = await findTool.execute(
      { pattern: "*.txt", limit: 1 },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.ok(
      diagnosticsOf(findLimited)?.some((d) => d.severity === "info" && d.code === "result_limit"),
    );
    assert.ok(outputText(findLimited).includes("1 results limit reached"));

    const grepBadRegex = await grepTool.execute({ pattern: "[" }, apiFor(env), BACKGROUND_CONTEXT);
    assert.equal((grepBadRegex as { isError?: boolean }).isError, true);
    assert.ok(
      diagnosticsOf(grepBadRegex)?.some(
        (d) => d.severity === "error" && d.code === "invalid_regex",
      ),
    );
    assert.ok(outputText(grepBadRegex).includes("Invalid regular expression"));

    const grepLimited = await grepTool.execute(
      { pattern: "hit", limit: 2 },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.ok(
      diagnosticsOf(grepLimited)?.some((d) => d.severity === "info" && d.code === "match_limit"),
    );

    const grepLongLine = await grepTool.execute(
      { pattern: "needle" },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.ok(
      diagnosticsOf(grepLongLine)?.some(
        (d) => d.severity === "info" && d.code === "lines_truncated",
      ),
    );
    assert.equal(
      (grepLongLine as { details?: { linesTruncated?: boolean } }).details?.linesTruncated,
      true,
    );
  });
});

test("grep emits typed GrepToolDetails with matches, context lines, and limit flags", async () => {
  await withEnv(async (env) => {
    await put(env, "sample.ts", "line1\nmatchA\nline3\nmatchB\nline5");
    const empty = await grepTool.execute(
      { pattern: "does-not-exist" },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(parseGrepToolDetails((empty as { details?: unknown }).details), {
      kind: "grep",
      matches: [],
    });
    const withCtx = await grepTool.execute(
      { pattern: "matchA", context: 1 },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(parseGrepToolDetails((withCtx as { details?: unknown }).details), {
      kind: "grep",
      matches: [
        { file: "sample.ts", line: 1, text: "line1", context: true },
        { file: "sample.ts", line: 2, text: "matchA" },
        { file: "sample.ts", line: 3, text: "line3", context: true },
      ],
    });
    const limited = await grepTool.execute(
      { pattern: "match", limit: 1 },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(parseGrepToolDetails((limited as { details?: unknown }).details), {
      kind: "grep",
      matches: [{ file: "sample.ts", line: 2, text: "matchA" }],
      matchLimitReached: 1,
    });
  });
});
