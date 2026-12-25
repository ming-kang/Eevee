import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolDiagnostic, ToolExecutionApi } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { grepTool } from "../src/extensions/coding-tools/grep.ts";
import { withTempDir } from "./harness.ts";

type ExecSpy = {
  readonly calls: { command: readonly string[]; signal: AbortSignal | undefined }[];
  readonly env: NodeExecutionEnv;
};

function spyEnv(base: NodeExecutionEnv): ExecSpy {
  const calls: { command: readonly string[]; signal: AbortSignal | undefined }[] = [];
  const env = new Proxy(base, {
    get(target, key) {
      if (key === "exec") {
        return (
          command: string | readonly string[],
          options: Parameters<NodeExecutionEnv["exec"]>[1],
          context: Parameters<NodeExecutionEnv["exec"]>[2],
        ) => {
          assert.ok(Array.isArray(command), "expected argv array exec without shell");
          calls.push({ command: command as readonly string[], signal: context.abortSignal });
          return target.exec(command, options, context);
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as NodeExecutionEnv;
  return { calls, env };
}

function apiFor(env: NodeExecutionEnv): ToolExecutionApi {
  return { env } as unknown as ToolExecutionApi;
}

function outputText(result: unknown): string {
  const output = (result as { output?: { type: string; text?: string }[] }).output ?? [];
  return output.map((part) => part.text ?? "").join("");
}

function matchesOf(result: unknown): { path: string; line: number; text: string }[] {
  const structured = (
    result as { structuredOutput?: { matches?: { path: string; line: number; text: string }[] } }
  ).structuredOutput;
  assert.ok(structured?.matches);
  return structured.matches;
}

test("grep runs rg --json via env.exec, never imports child_process, and never reads files into JS", async () => {
  const source = await readFile(
    new URL("../src/extensions/coding-tools/grep.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /child_process/);
  assert.doesNotMatch(source, /readBinaryFile/);

  await withTempDir(async (dir) => {
    await writeFile(`${dir}/one.ts`, "needle line\n");
    const base = new NodeExecutionEnv({ cwd: dir });
    const spy = spyEnv(base);
    const result = await grepTool.execute(
      { pattern: "needle" },
      apiFor(spy.env),
      BACKGROUND_CONTEXT,
    );
    assert.equal(spy.calls.length, 1);
    const command = spy.calls[0]?.command ?? [];
    assert.equal(command[0], "rg");
    assert.ok(command.includes("--json"));
    assert.equal(command.at(-1), ".");
    assert.equal(matchesOf(result).length, 1);
    assert.equal(spy.calls[0]?.signal?.aborted, false);
  });
});

test("grep early-stops by aborting rg once matches exceed limit", async () => {
  await withTempDir(async (dir) => {
    const big = `${Array.from({ length: 200_000 }, (_, i) => `hit line ${i} ${"x".repeat(80)}`).join("\n")}\n`;
    await writeFile(`${dir}/huge.txt`, big);
    await writeFile(`${dir}/other.txt`, "hit in second file\n");
    const base = new NodeExecutionEnv({ cwd: dir });
    const spy = spyEnv(base);

    const one = await grepTool.execute(
      { pattern: "hit", limit: 1 },
      apiFor(spy.env),
      BACKGROUND_CONTEXT,
    );
    assert.equal(matchesOf(one).length, 1);
    assert.deepEqual((one as { details?: unknown }).details, {
      kind: "grep",
      matches: [{ file: "huge.txt", line: 1, text: `${"hit line 0"} ${"x".repeat(80)}` }],
      matchLimitReached: 1,
    });
    assert.equal(spy.calls[0]?.signal?.aborted, true);

    const two = await grepTool.execute(
      { pattern: "hit", limit: 2 },
      apiFor(spy.env),
      BACKGROUND_CONTEXT,
    );
    assert.equal(matchesOf(two).length, 2);
    assert.equal(
      (two as { details?: { matchLimitReached?: number } }).details?.matchLimitReached,
      2,
    );

    const withContext = await grepTool.execute(
      { pattern: "^hit line (10|20) ", context: 2, limit: 1 },
      apiFor(spy.env),
      BACKGROUND_CONTEXT,
    );
    const rows = matchesOf(withContext);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.line, 11);
    const detailRows =
      (withContext as { details?: { matches: { line: number; context?: boolean }[] } }).details
        ?.matches ?? [];
    assert.deepEqual(
      detailRows.map((row) => [row.line, row.context === true]),
      [
        [9, true],
        [10, true],
        [11, false],
        [12, true],
        [13, true],
      ],
    );
    assert.equal(
      (withContext as { details?: { matchLimitReached?: number } }).details?.matchLimitReached,
      1,
    );
  });
});

test("grep supports glob braces, literal, ignoreCase, path subdirectory, CJK names, and skips binary files", async () => {
  await withTempDir(async (dir) => {
    const env = new NodeExecutionEnv({ cwd: dir });
    const { mkdir } = await import("node:fs/promises");
    await mkdir(`${dir}/sub/中文目录`, { recursive: true });
    await writeFile(`${dir}/a.ts`, "literal a.b[c] here\nalpha\n");
    await writeFile(`${dir}/b.tsx`, "aXb[c] nope\nALPHA\n");
    await writeFile(`${dir}/c.md`, "a.b[c] md\n");
    await writeFile(`${dir}/sub/中文目录/文件.ts`, "中文 needle 内容\n");

    const globbed = await grepTool.execute(
      { pattern: "alpha", glob: "{a,b}.{ts,tsx}", ignoreCase: true, path: "." },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    const globPaths = matchesOf(globbed)
      .map((m) => m.path)
      .sort();
    assert.deepEqual(globPaths, ["a.ts", "b.tsx"]);

    const literal = await grepTool.execute(
      { pattern: "a.b[c]", literal: true, glob: "*.{ts,md}" },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(
      matchesOf(literal)
        .map((m) => m.path)
        .sort(),
      ["a.ts", "c.md"],
    );

    const inSub = await grepTool.execute(
      { pattern: "needle", path: "sub" },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.deepEqual(matchesOf(inSub), [
      { path: "中文目录/文件.ts", line: 1, text: "中文 needle 内容" },
    ]);

    await writeFile(
      `${dir}/bin.dat`,
      Buffer.concat([Buffer.from("needle\0", "utf8"), Buffer.from([0xff, 0xfe])]),
    );
    const binarySkipped = await grepTool.execute(
      { pattern: "needle", glob: "*.dat" },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.equal(matchesOf(binarySkipped).length, 0);
    assert.equal(outputText(binarySkipped), "No matches found");

    const badRegex = await grepTool.execute({ pattern: "[" }, apiFor(env), BACKGROUND_CONTEXT);
    assert.equal((badRegex as { isError?: boolean }).isError, true);
    assert.ok(outputText(badRegex).includes("Invalid regular expression"));
    assert.ok(
      (badRegex as { diagnostics?: readonly ToolDiagnostic[] }).diagnostics?.some(
        (d) => d.code === "invalid_regex" && d.severity === "error",
      ),
    );

    const lookbehind = await grepTool.execute(
      { pattern: "(?=a)b" },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    assert.equal((lookbehind as { isError?: boolean }).isError, true);
    assert.ok(outputText(lookbehind).includes("Invalid regular expression"));

    const userCancel = withAbortSignal(
      AbortSignal.abort(new Error("user stopped")),
      BACKGROUND_CONTEXT,
    );
    await assert.rejects(
      grepTool.execute({ pattern: "alpha" }, apiFor(env), userCancel),
      /user stopped/,
    );
  });
});

test("grep with positive glob filter still respects .gitignore", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "eevee-grep-ignore-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "sub"), { recursive: true });
  await writeFile(join(dir, "keep.ts"), "needle here\n");
  await writeFile(join(dir, "sub", "also.ts"), "needle here\n");
  await writeFile(join(dir, "ignored.ts"), "needle here\n");
  await writeFile(join(dir, "sub", "ignored.md"), "needle here\n");
  await writeFile(join(dir, ".gitignore"), "ignored.ts\nsub/ignored.md\n");
  const env = new NodeExecutionEnv({ cwd: dir });
  t.after(() => env.cleanup(BACKGROUND_CONTEXT));

  const result = await grepTool.execute(
    { pattern: "needle", glob: "*.ts" },
    apiFor(env),
    BACKGROUND_CONTEXT,
  );
  assert.notEqual((result as { isError?: boolean }).isError, true);
  const text = outputText(result);
  assert.match(text, /keep\.ts/);
  assert.match(text, /also\.ts/);
  assert.doesNotMatch(text, /ignored\.ts/);

  const brace = await grepTool.execute(
    { pattern: "needle", glob: "{keep,other}.ts" },
    apiFor(env),
    BACKGROUND_CONTEXT,
  );
  assert.match(outputText(brace), /keep\.ts/);
  assert.doesNotMatch(outputText(brace), /also\.ts/);
  assert.doesNotMatch(outputText(brace), /ignored\.ts/);
});
