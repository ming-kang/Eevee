import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ToolDiagnostic, ToolExecutionApi } from "@earendil-works/pi-durable";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { findTool } from "../src/extensions/coding-tools/find.ts";
import { compileGlob } from "../src/extensions/coding-tools/listings.ts";
import { withTempDir } from "./harness.ts";

function apiFor(env: NodeExecutionEnv): ToolExecutionApi {
  return { env } as unknown as ToolExecutionApi;
}

async function put(env: NodeExecutionEnv, rel: string, content = ""): Promise<void> {
  await mkdir(join(env.cwd, dirname(rel)), { recursive: true });
  await writeFile(join(env.cwd, rel), content);
}

function pathsOf(result: unknown): string[] {
  const structured = (result as { structuredOutput?: { paths?: string[] } } | undefined)
    ?.structuredOutput;
  assert.ok(structured?.paths);
  return structured.paths;
}

function textOf(result: unknown): string {
  const output = (result as { output?: { type: string; text?: string }[] }).output ?? [];
  return output.map((part) => part.text ?? "").join("");
}

function withExec(base: NodeExecutionEnv, exec: NodeExecutionEnv["exec"]): NodeExecutionEnv {
  return new Proxy(base, {
    get(target, key) {
      if (key === "exec") return exec;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as NodeExecutionEnv;
}

test("find supports brace globs, character classes, and nested **/ patterns", async () => {
  await withEnv(async (env) => {
    await put(env, "a.ts");
    await put(env, "b.tsx");
    await put(env, "c.ts");
    await put(env, "d.js");
    await put(env, "src/foo/x.ts");
    await put(env, "src/deep/foo/y.tsx");
    await put(env, "foo/root.ts");
    await put(env, "foo/sub/deep.ts");

    const braces = pathsOf(
      await findTool.execute({ pattern: "*.{ts,tsx}" }, apiFor(env), BACKGROUND_CONTEXT),
    ).sort();
    assert.deepEqual(braces, [
      "a.ts",
      "b.tsx",
      "c.ts",
      "foo/root.ts",
      "foo/sub/deep.ts",
      "src/deep/foo/y.tsx",
      "src/foo/x.ts",
    ]);

    const classes = pathsOf(
      await findTool.execute({ pattern: "[ab].tsx" }, apiFor(env), BACKGROUND_CONTEXT),
    );
    assert.deepEqual(classes, ["b.tsx"]);
    const ranges = pathsOf(
      await findTool.execute({ pattern: "[a-b].ts" }, apiFor(env), BACKGROUND_CONTEXT),
    ).sort();
    assert.deepEqual(ranges, ["a.ts"]);

    const nested = pathsOf(
      await findTool.execute({ pattern: "**/foo/*.ts" }, apiFor(env), BACKGROUND_CONTEXT),
    ).sort();
    assert.deepEqual(nested, ["foo/root.ts", "src/foo/x.ts"]);

    const prefixed = pathsOf(
      await findTool.execute({ pattern: "./src/**/*.ts" }, apiFor(env), BACKGROUND_CONTEXT),
    ).sort();
    assert.deepEqual(prefixed, ["src/foo/x.ts"]);

    const windowsStyle = pathsOf(
      await findTool.execute({ pattern: "src\\*\\*.ts" }, apiFor(env), BACKGROUND_CONTEXT),
    ).sort();
    assert.deepEqual(windowsStyle, ["src/foo/x.ts"]);
  });
});

async function withEnv(fn: (env: NodeExecutionEnv) => Promise<void>): Promise<void> {
  await withTempDir(async (dir) => {
    await fn(new NodeExecutionEnv({ cwd: dir }));
  });
}

test("find excludes .git and gitignored paths in git work trees and plain directories", async () => {
  for (const gitBoundary of [true, false]) {
    await withTempDir(
      async (dir) => {
        const env = new NodeExecutionEnv({ cwd: dir });
        await put(env, ".git/config", "[core]\n");
        await put(env, "sub/.git/config", "[core]\n");
        await put(env, ".gitignore", "ignored/\n*.log\n");
        await put(env, "ignored/a.ts");
        await put(env, "debug.log");
        await put(env, ".hidden.ts");
        await put(env, "keep.ts");
        const paths = pathsOf(
          await findTool.execute({ pattern: "*" }, apiFor(env), BACKGROUND_CONTEXT),
        );
        assert.ok(paths.includes("keep.ts"));
        assert.ok(paths.includes(".hidden.ts"));
        assert.ok(paths.includes(".gitignore"));
        assert.ok(!paths.some((p) => p.includes(".git/")));
        assert.ok(!paths.some((p) => p.startsWith("ignored/")));
        assert.ok(!paths.includes("debug.log"));
        assert.ok(paths.every((p) => !p.includes("\\") && !p.startsWith("./")));
      },
      { gitBoundary },
    );
  }
});

test("find returns separator-normalized relative paths under subdirectory path and honors limit", async () => {
  await withEnv(async (env) => {
    for (let i = 0; i < 30; i++) await put(env, `sub/nested/file${i}.ts`);
    await put(env, "sub/other.ts");
    const result = await findTool.execute(
      { pattern: "*.ts", path: join("sub", "nested"), limit: 3 },
      apiFor(env),
      BACKGROUND_CONTEXT,
    );
    const paths = pathsOf(result);
    assert.equal(paths.length, 3);
    assert.ok(paths.every((p) => p.startsWith("file") && p.endsWith(".ts") && !p.includes("\\")));
    const structured = (
      result as { structuredOutput: { resultLimitReached?: number; truncated: boolean } }
    ).structuredOutput;
    assert.equal(structured.resultLimitReached, 3);
    assert.equal(structured.truncated, false);
    assert.match(textOf(result), /3 results limit reached/);
    const diagnostics = (result as { diagnostics?: readonly ToolDiagnostic[] }).diagnostics ?? [];
    assert.ok(diagnostics.some((d) => d.code === "result_limit" && d.severity === "info"));
  });
});

test("find streams rg --files argv without shell, splits chunks safely, and aborts early at limit", async () => {
  await withEnv(async (env) => {
    await put(env, "seed.ts");
    let seenCommand: readonly string[] | undefined;
    let seenCwd: string | undefined;
    let seenSignal: AbortSignal | undefined;
    const exec: NodeExecutionEnv["exec"] = async (command, options, context) => {
      assert.ok(Array.isArray(command));
      seenCommand = command;
      seenCwd = options?.cwd;
      seenSignal = context.abortSignal;
      const chunks = ["./src/a.tsx\n./src/b", ".ts\n./ignored.log\n./src/c.ts\n"];
      for (const chunk of chunks) {
        if (context.abortSignal?.aborted) break;
        options?.onOutput?.(chunk, context, { stream: "stdout" });
      }
      if (context.abortSignal?.aborted) {
        return { ok: false, error: new ExecutionError("aborted", "aborted") };
      }
      return { ok: true, value: { exitCode: 0 } };
    };
    const proxied = withExec(env, exec);
    const result = await findTool.execute(
      { pattern: "*.{ts,tsx}", limit: 2 },
      apiFor(proxied),
      BACKGROUND_CONTEXT,
    );
    assert.ok(seenCommand);
    assert.equal(seenCommand[0], "rg");
    assert.ok(seenCommand.includes("--files"));
    assert.ok(!seenCommand.includes("fd"));
    assert.equal(typeof seenCwd, "string");
    assert.deepEqual(pathsOf(result).sort(), ["src/a.tsx", "src/b.ts"]);
    assert.equal(seenSignal?.aborted, true);
  });
});

test("find does not return partial results when the caller aborts", async () => {
  await withEnv(async (env) => {
    await put(env, "a.ts");
    const controller = new AbortController();
    const exec: NodeExecutionEnv["exec"] = async (_command, options, context) => {
      options?.onOutput?.("./a.ts\n", context, { stream: "stdout" });
      controller.abort(new Error("caller stopped find"));
      return { ok: false, error: new ExecutionError("aborted", "aborted") };
    };
    const proxied = withExec(env, exec);
    const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
    await assert.rejects(
      findTool.execute({ pattern: "*.ts" }, apiFor(proxied), context),
      /caller stopped find/,
    );
  });
});

test("find falls back to bounded streaming walk on spawn_error with full glob and gitignore", async () => {
  await withEnv(async (env) => {
    await put(env, ".gitignore", "ignored/\n");
    await put(env, "a.ts");
    await put(env, "b.tsx");
    await put(env, "c.js");
    await put(env, "ignored/d.ts");
    let execCalls = 0;
    const exec: NodeExecutionEnv["exec"] = async () => {
      execCalls++;
      return { ok: false, error: new ExecutionError("spawn_error", "rg not found") };
    };
    const proxied = withExec(env, exec);
    const result = await findTool.execute(
      { pattern: "*.{ts,tsx}" },
      apiFor(proxied),
      BACKGROUND_CONTEXT,
    );
    assert.equal(execCalls, 1);
    assert.deepEqual(pathsOf(result).sort(), ["a.ts", "b.tsx"]);

    const classed = await findTool.execute(
      { pattern: "[ab].{ts,tsx}", limit: 1 },
      apiFor(proxied),
      BACKGROUND_CONTEXT,
    );
    assert.equal(pathsOf(classed).length, 1);

    let listDirCalls = 0;
    const counting = new Proxy(proxied, {
      get(target, key) {
        if (key === "listDir") {
          return async (...args: Parameters<NodeExecutionEnv["listDir"]>) => {
            listDirCalls++;
            return target.listDir(...args);
          };
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as NodeExecutionEnv;
    for (let i = 0; i < 300; i++) await put(env, `bulk/f${i}.ts`);
    const limited = await findTool.execute(
      { pattern: "bulk/*.ts", limit: 2 },
      apiFor(counting),
      BACKGROUND_CONTEXT,
    );
    assert.equal(pathsOf(limited).length, 2);
    assert.ok(
      listDirCalls <= 3,
      `fallback kept walking after limit: ${listDirCalls} listDir calls`,
    );
  });
});

test("find surfaces non-spawn rg failures and does not silently rescan", async () => {
  await withEnv(async (env) => {
    await put(env, "a.ts");
    let execCalls = 0;
    const exec: NodeExecutionEnv["exec"] = async () => {
      execCalls++;
      return {
        ok: true as const,
        value: { exitCode: 2 },
      };
    };
    const proxied = withExec(env, exec);
    const result = await findTool.execute({ pattern: "[" }, apiFor(proxied), BACKGROUND_CONTEXT);
    assert.equal(execCalls, 1);
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /rg exited with code 2/);
  });
});

test("find uses env.listFiles when the environment provides it", async () => {
  await withEnv(async (env) => {
    let execCalled = false;
    const proxied = new Proxy(env, {
      get(target, key) {
        if (key === "exec") {
          return async () => {
            execCalled = true;
            return { ok: true, value: { exitCode: 0 } };
          };
        }
        if (key === "listFiles") {
          return async () => ({
            ok: true as const,
            value: {
              entries: [
                { path: "src/a.ts", kind: "file" as const },
                { path: "src/dir", kind: "directory" as const },
                { path: "src/b.tsx", kind: "file" as const },
              ],
              truncated: false,
            },
          });
        }
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as NodeExecutionEnv;
    const result = await findTool.execute(
      { pattern: "*.{ts,tsx}" },
      apiFor(proxied),
      BACKGROUND_CONTEXT,
    );
    assert.equal(execCalled, false);
    assert.deepEqual(pathsOf(result), ["src/a.ts", "src/b.tsx"]);
  });
});

test("find handles non-UTF-8 or unicode filenames without crashing", async () => {
  await withEnv(async (env) => {
    if (process.platform !== "win32") {
      const rawName = Buffer.concat([
        Buffer.from(`${env.cwd}/odd-`),
        Buffer.from([0xff, 0xfe]),
        Buffer.from(".ts"),
      ]);
      await writeFile(rawName, "x");
    } else {
      await put(env, "中文🚀.ts");
    }
    const result = await findTool.execute({ pattern: "*.ts" }, apiFor(env), BACKGROUND_CONTEXT);
    assert.ok(Array.isArray(pathsOf(result)));
  });
});

test("compileGlob supports full glob syntax and escapes regex metacharacters", () => {
  for (const [pattern, path, expected] of [
    ["*.{ts,tsx}", "deep/a.tsx", true],
    ["*.{ts,tsx}", "deep/a.js", false],
    ["{src,lib}/**/*.{ts,tsx}", "lib/x/y.tsx", true],
    ["{src,lib}/**/*.{ts,tsx}", "app/x.ts", false],
    ["[ab].ts", "a.ts", true],
    ["[ab].ts", "c.ts", false],
    ["[!a].ts", "b.ts", true],
    ["[!a].ts", "a.ts", false],
    ["file(a)+b?.ts", "file(a)+b1.ts", true],
    ["file(a)+b?.ts", "fileXaY+b1.ts", false],
    ["**/foo/*.ts", "foo/a.ts", true],
    ["**/foo/*.ts", "x/y/foo/a.ts", true],
    ["**/foo/*.ts", "x/y/foo/sub/a.ts", false],
    ["./src\\*.ts", "src/a.ts", true],
  ] as const) {
    assert.equal(compileGlob(pattern)(path), expected, `${pattern} vs ${path}`);
  }
});
