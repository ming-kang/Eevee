import assert from "node:assert/strict";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  getConfigValueEnvVarNames,
  isCommandConfigValue,
  isConfigValueConfigured,
  resolveConfigRecordStrict,
  resolveConfigValue,
  resolveHeaders,
  resolveHeadersStrict,
} from "../src/shared/config-value.ts";
import { withFileLock, writeFileAtomic } from "../src/shared/file-lock.ts";
import {
  errorCode,
  errorMessage,
  isEnoent,
  isRecord,
  isStringRecord,
} from "../src/shared/guards.ts";
import { createIgnoreRule, isIgnoredByRules } from "../src/shared/ignore.ts";
import { JsoncParseError, parseJsonc, stripBom } from "../src/shared/json.ts";
import { LockedJsonMapStore } from "../src/shared/json-map-store.ts";
import { expandHome } from "../src/shared/paths.ts";
import {
  alignUtf8End,
  alignUtf8Start,
  formatSize,
  truncateHead,
  utf8HeadBytes,
  utf8HeadClip,
  utf8TailClip,
} from "../src/shared/truncate.ts";
import { escapeXml, escapeXmlAttr } from "../src/shared/xml.ts";
import { withTempDir } from "./harness.ts";

test("stripBom and parseJsonc handle BOM, comments, escapes, trailing commas, and error positions", () => {
  for (const [input, expected] of [
    ["\ufeff{}", "{}"],
    ["{}", "{}"],
    ["", ""],
    ["a\ufeffb", "a\ufeffb"],
  ] as const) {
    assert.equal(stripBom(input), expected);
  }
  const parsed = parseJsonc(
    [
      "\ufeff{",
      "  // line comment",
      '  "a": 1, /* inline */ "b": "http://x//y",',
      "  /* multi",
      "     line */",
      '  "c": "/* not a comment */",',
      '  "d": "x\\"//y",',
      "}",
    ].join("\n"),
  ) as Record<string, unknown>;
  assert.deepEqual(parsed, { a: 1, b: "http://x//y", c: "/* not a comment */", d: 'x"//y' });

  const bad = [
    "{",
    "  // comment line",
    "  /* multi",
    "     line",
    "     comment */",
    '  "bad": ,',
    "}",
  ].join("\n");
  assert.throws(
    () => parseJsonc(bad),
    (error: unknown) => error instanceof JsoncParseError && error.line === 6 && error.column === 10,
  );
});

test("resolveConfigValue resolves variables, escapes, malformed sequences, and classification helpers", () => {
  const env = { HOST: "example.com", PORT: "8080", EMPTY: "", SET: "x" };
  const cases: Array<[string, string | undefined]> = [
    ["literal", "literal"],
    ["https://$HOST/api", "https://example.com/api"],
    [`https://\${HOST}:\${PORT}`, "https://example.com:8080"],
    ["$MISSING", undefined],
    ["pre$MISSINGpost", undefined],
    ["$EMPTY", undefined],
    ["$$SET", "$SET"],
    ["$!cmd", "!cmd"],
    ["100$$", "100$"],
    ["$", "$"],
    [`\${unclosed`, `\${unclosed`],
    [`\${not valid name}`, `\${not valid name}`],
    ["$1abc", "$1abc"],
  ];
  for (const [input, expected] of cases)
    assert.equal(resolveConfigValue(input, env), expected, input);

  assert.equal(isCommandConfigValue("!echo hi"), true);
  assert.equal(isCommandConfigValue("$!echo hi"), false);
  assert.deepEqual(getConfigValueEnvVarNames(`https://$HOST:\${PORT}/$HOST`), ["HOST", "PORT"]);
  assert.deepEqual(getConfigValueEnvVarNames("!echo hi"), []);
  for (const [value, configured] of [
    ["literal", true],
    ["$SET", true],
    ["$MISSING", false],
    ["!echo hi", true],
    ["!", false],
  ] as const) {
    assert.equal(isConfigValueConfigured(value, env), configured, value);
  }
});

test("resolveConfigValue does not leak ambient process.env when an explicit env is provided", () => {
  const prev = process.env.EEVEE_AMBIENT_LEAK_TEST;
  process.env.EEVEE_AMBIENT_LEAK_TEST = "leaked-secret";
  try {
    assert.equal(resolveConfigValue("$EEVEE_AMBIENT_LEAK_TEST"), "leaked-secret");
    assert.equal(resolveConfigValue("$EEVEE_AMBIENT_LEAK_TEST", {}), undefined);
    assert.equal(
      resolveConfigValue("$EEVEE_AMBIENT_LEAK_TEST", { EEVEE_AMBIENT_LEAK_TEST: "" }),
      undefined,
    );
    assert.equal(isConfigValueConfigured("$EEVEE_AMBIENT_LEAK_TEST", {}), false);
    assert.equal(
      resolveConfigValue("$EEVEE_AMBIENT_LEAK_TEST", { EEVEE_AMBIENT_LEAK_TEST: "isolated" }),
      "isolated",
    );
  } finally {
    if (prev === undefined) delete process.env.EEVEE_AMBIENT_LEAK_TEST;
    else process.env.EEVEE_AMBIENT_LEAK_TEST = prev;
  }
});

test("resolveConfigValue executes !commands with forwarded env and optional caller-owned cache", () => {
  assert.equal(resolveConfigValue("!echo eevee-test-output"), "eevee-test-output");
  assert.equal(resolveConfigValue("!definitely-not-a-real-command-eevee"), undefined);
  const readEnvCmd = `!"${process.execPath}" -e "console.log(process.env.EEVEE_CMD_ENV ?? 'missing')"`;
  assert.equal(
    resolveConfigValue(readEnvCmd, { EEVEE_CMD_ENV: "from-injected-env" }),
    "from-injected-env",
  );
  assert.equal(resolveConfigValue(readEnvCmd, {}), "missing");

  const hrtimeCmd = `!"${process.execPath}" -e "console.log(process.hrtime.bigint().toString())"`;
  const cacheA = new Map<string, string | undefined>();
  const cacheB = new Map<string, string | undefined>();
  const cachedA1 = resolveConfigValue(hrtimeCmd, {}, { commandCache: cacheA });
  const cachedA2 = resolveConfigValue(hrtimeCmd, {}, { commandCache: cacheA });
  const cachedB1 = resolveConfigValue(hrtimeCmd, {}, { commandCache: cacheB });
  assert.ok(cachedA1);
  assert.equal(cachedA1, cachedA2);
  assert.notEqual(cachedA1, cachedB1);
});

test("header and record resolution drop or strictly report unresolved values", () => {
  const env = { TOKEN: "abc" };
  assert.deepEqual(resolveHeaders({ Authorization: "Bearer $TOKEN", "X-Skip": "$MISSING" }, env), {
    Authorization: "Bearer abc",
  });
  assert.equal(resolveHeaders({ "X-Skip": "$MISSING" }, env), undefined);
  assert.equal(resolveHeaders(undefined, env), undefined);
  assert.deepEqual(resolveHeadersStrict({ Authorization: "Bearer $TOKEN" }, env), {
    Authorization: "Bearer abc",
  });
  assert.throws(
    () => resolveHeadersStrict({ "X-Token": "$FIRST-$SECOND" }, { FIRST: "one" }),
    /X-Token.*SECOND/,
  );
  assert.throws(
    () => resolveHeadersStrict({ "X-Command": "!definitely-not-a-real-command-eevee" }, {}),
    /X-Command.*!command/,
  );
  assert.deepEqual(
    resolveConfigRecordStrict({ VAR: "$VALUE" }, { VALUE: "ok" }, { label: "env" }),
    {
      VAR: "ok",
    },
  );
  assert.throws(
    () => resolveConfigRecordStrict({ VAR: "$MISSING_VAR" }, {}, { label: "env" }),
    /Failed to resolve env "VAR": missing environment variable: MISSING_VAR/,
  );
  assert.throws(
    () =>
      resolveConfigRecordStrict(
        { VAR: "$MISSING_ONE-$MISSING_TWO" },
        {},
        {
          formatError: (failure) =>
            new Error(`custom ${failure.key}: ${failure.missingEnvVars.join(",")}`),
        },
      ),
    /custom VAR: MISSING_ONE,MISSING_TWO/,
  );
});

test("formatSize and truncateHead enforce byte and line limits", () => {
  for (const [input, expected] of [
    [0, "0B"],
    [1023, "1023B"],
    [1024, "1.0KB"],
    [50 * 1024, "50.0KB"],
    [1024 * 1024, "1.0MB"],
    [3 * 1024 * 1024, "3.0MB"],
  ] as const) {
    assert.equal(formatSize(input), expected);
  }
  const untouched = truncateHead("a\nb\nc", { maxLines: 10, maxBytes: 100 });
  assert.deepEqual(
    [untouched.content, untouched.truncated, untouched.truncatedBy, untouched.totalLines],
    ["a\nb\nc", false, null, 3],
  );
  const lines = Array.from({ length: 10 }, (_, i) => `line${i}`).join("\n");
  const byLines = truncateHead(lines, { maxLines: 3, maxBytes: 10_000 });
  assert.deepEqual(
    [byLines.content, byLines.truncatedBy, byLines.outputLines, byLines.totalLines],
    ["line0\nline1\nline2", "lines", 3, 10],
  );
  const byBytes = truncateHead(lines, { maxLines: 100, maxBytes: 12 });
  assert.equal(byBytes.truncatedBy, "bytes");
  assert.equal(byBytes.content, "line0\nline1");
  assert.ok(byBytes.outputBytes <= 12);
});

test("writeFileAtomic and withFileLock write, serialize, break stale locks, and abort waiters", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "nested", "data.json");
    await writeFileAtomic(file, '{"a":1}');
    assert.equal(await readFile(file, "utf8"), '{"a":1}');
    await writeFileAtomic(file, '{"a":2}');
    assert.equal(await readFile(file, "utf8"), '{"a":2}');

    const locked = join(dir, "locked.txt");
    const order: string[] = [];
    const first = withFileLock(locked, async () => {
      order.push("first:start");
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("first:end");
    });
    const second = withFileLock(locked, async () => {
      order.push("second:start");
      order.push("second:end");
    });
    await Promise.all([first, second]);
    assert.deepEqual(order, ["first:start", "first:end", "second:start", "second:end"]);
    await assert.rejects(stat(`${locked}.lock`));

    const stale = join(dir, "stale.txt");
    await mkdir(`${stale}.lock`, { recursive: true });
    const past = new Date(Date.now() - 60_000);
    await utimes(`${stale}.lock`, past, past);
    assert.equal(await withFileLock(stale, async () => "acquired"), "acquired");
    await assert.rejects(stat(`${stale}.lock`));

    const abortFile = join(dir, "abort-queue.txt");
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const holder = withFileLock(abortFile, async () => {
      events.push("first:start");
      await gate;
      events.push("first:end");
    });
    const abortedWaiter = withFileLock(
      abortFile,
      async () => {
        events.push("second:should-not-run");
      },
      AbortSignal.timeout(30),
    );
    const third = withFileLock(abortFile, async () => {
      events.push("third:start");
      events.push("third:end");
    });
    await assert.rejects(
      abortedWaiter,
      (err: unknown) => err instanceof Error && err.name === "TimeoutError",
    );
    assert.deepEqual(events, ["first:start"]);
    releaseFirst();
    await Promise.all([holder, third]);
    assert.deepEqual(events, ["first:start", "first:end", "third:start", "third:end"]);
    await assert.rejects(stat(`${abortFile}.lock`));
  });
});

test("guards, expandHome, XML escaping, ignore rules, and UTF-8 helpers behave across tables", () => {
  for (const [value, expected] of [
    [{ a: 1 }, true],
    [null, false],
    [[1, 2], false],
    ["str", false],
  ] as const) {
    assert.equal(isRecord(value), expected);
  }
  assert.equal(isStringRecord({ a: "x", b: "y" }), true);
  assert.equal(isStringRecord({ a: "x", b: 1 }), false);
  assert.equal(isStringRecord(null), false);
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage("plain"), "plain");
  assert.equal(errorMessage(42), "42");
  const enoent = Object.assign(new Error("missing"), { code: "ENOENT" });
  const eacces = Object.assign(new Error("denied"), { code: "EACCES" });
  assert.equal(errorCode(enoent), "ENOENT");
  assert.equal(errorCode(new Error("no code")), undefined);
  assert.equal(isEnoent(enoent), true);
  assert.equal(isEnoent(eacces), false);
  assert.equal(isEnoent("ENOENT"), false);

  assert.equal(expandHome("~"), homedir());
  assert.equal(expandHome("~/sub/file"), join(homedir(), "sub/file"));
  assert.equal(expandHome("/abs/path"), "/abs/path");
  assert.equal(expandHome("~other/file"), "~other/file");
  assert.equal(
    expandHome("~\\sub\\file"),
    process.platform === "win32" ? join(homedir(), "sub\\file") : "~\\sub\\file",
  );

  assert.equal(escapeXml('a & <b> "c"'), 'a &amp; &lt;b&gt; "c"');
  assert.equal(escapeXmlAttr('a & <b> "c"'), "a &amp; &lt;b&gt; &quot;c&quot;");

  const rules = [createIgnoreRule("", "*.log\ndist/\n"), createIgnoreRule("sub", "!keep.log\n")];
  for (const [path, isDir, expected] of [
    ["root.log", false, true],
    ["dist", true, true],
    ["dist/bundle.js", false, true],
    ["sub/drop.log", false, true],
    ["sub/keep.log", false, false],
    ["src/index.ts", false, false],
  ] as const) {
    assert.equal(isIgnoredByRules(rules, path, isDir), expected, path);
  }

  const sample = "a€😀b";
  const bytes = Buffer.from(sample, "utf8");
  assert.equal(bytes.length, 9);
  for (const [offset, expected] of [
    [-2, 0],
    [1, 1],
    [2, 4],
    [3, 4],
    [5, 8],
  ] as const) {
    assert.equal(alignUtf8Start(bytes, offset), expected);
  }
  for (const [offset, expected] of [
    [0, 0],
    [1, 1],
    [2, 1],
    [3, 1],
    [4, 4],
    [7, 4],
    [8, 8],
    [100, 9],
  ] as const) {
    assert.equal(alignUtf8End(bytes, offset), expected);
  }
  for (const [n, expected] of [
    [0, ""],
    [3, "a"],
    [4, "a€"],
    [7, "a€"],
    [8, "a€😀"],
    [9, sample],
  ] as const) {
    assert.equal(utf8HeadClip(sample, n), expected);
  }
  assert.equal(utf8HeadBytes(sample, 7).toString("utf8"), "a€");
  for (const [n, expected] of [
    [0, ""],
    [1, "b"],
    [4, "b"],
    [5, "😀b"],
    [7, "😀b"],
    [8, "€😀b"],
    [9, sample],
  ] as const) {
    assert.equal(utf8TailClip(sample, n), expected);
  }
});

test("LockedJsonMapStore reads JSONC/BOM, enforces validation and 0o600 mode, and serializes writes", async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, "map.json");
    const store = new LockedJsonMapStore<{ readonly value: number }>({
      filePath,
      invalidRootMessage: "Root must be object",
      formatParseError: (error) => new Error(`Parse failure: ${errorMessage(error)}`),
      wrapError: (error) => new Error(`Wrapped: ${errorMessage(error)}`),
      validateEntry: (key, entry) => {
        if (!isRecord(entry) || typeof entry.value !== "number") {
          throw new Error(`Bad entry ${key}`);
        }
        return { value: entry.value };
      },
    });
    assert.deepEqual(await store.readAll(), {});
    assert.equal(await store.get("missing"), undefined);
    assert.equal(await store.delete("missing"), false);
    await Promise.all([
      store.set("a", { value: 1 }),
      store.set("b", { value: 2 }),
      store.modify("c", (current) => ({ value: (current?.value ?? 0) + 3 })),
    ]);
    assert.deepEqual(await store.readAll(), { a: { value: 1 }, b: { value: 2 }, c: { value: 3 } });
    if (process.platform !== "win32") assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.deepEqual(await store.modify("a", () => undefined), { value: 1 });
    assert.equal(await store.delete("b"), true);
    assert.equal(await store.get("b"), undefined);
    await writeFile(filePath, '\ufeff{ // comment\n  "k": { "value": 9 }\n}');
    assert.deepEqual(await store.get("k"), { value: 9 });
    await writeFile(filePath, "{ bad json");
    await assert.rejects(store.readAll(), /Wrapped: Parse failure:/);
    await writeFile(filePath, "[]");
    await assert.rejects(store.readAll(), /Wrapped: Root must be object/);
    await writeFile(filePath, JSON.stringify({ bad: { value: "nope" } }));
    await assert.rejects(store.readAll(), /Wrapped: Bad entry bad/);
  });
});
