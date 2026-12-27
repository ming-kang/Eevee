import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { effectiveAccess } from "./access.ts";

const source = join(dirname(fileURLToPath(import.meta.url)), "..");

// Granting access lets text run as a program, so every <Markdown> that does is listed here on purpose.
const GRANTED: Readonly<Record<string, readonly string[]>> = {
  "board-detail.tsx": ['"local"'],
  "transcript-message.tsx": ['{chat && item.kind === "assistant" ? "full" : "none"}'],
};

test("only Router replies can run actions; Ticket bodies can render local controls", () => {
  const granted: Record<string, string[]> = {};
  let calls = 0;
  for (const entry of readdirSync(source, { recursive: true, encoding: "utf8" })) {
    if (!entry.endsWith(".tsx")) continue;
    const code = readFileSync(join(source, entry), "utf8");
    for (const [tag] of code.matchAll(
      /<Markdown(?=[\s/>])(?:[^{}>]|\{(?:[^{}]|\{[^{}]*\})*\})*>/g,
    )) {
      calls += 1;
      const access = /\sgenui=(\{(?:[^{}]|\{[^{}]*\})*\}|"[^"]*")/.exec(tag)?.[1];
      if (!access) continue;
      const file = relative(source, join(source, entry)).split(sep).join("/");
      granted[file] = [...(granted[file] ?? []), access];
    }
  }
  assert.ok(calls >= 10, `found ${calls} calls`);
  assert.deepEqual(granted, GRANTED);
});

test("a reply gains its actions once it is finished, and loses everything when switched off", () => {
  const on = { enabled: true, streaming: false };
  assert.equal(effectiveAccess("full", on), "full");
  assert.equal(effectiveAccess("full", { ...on, streaming: true }), "local");
  assert.equal(effectiveAccess("local", { ...on, streaming: true }), "local");
  assert.equal(effectiveAccess("local", on), "local");
  for (const end of ["stopped", "cut-off"] as const)
    assert.equal(effectiveAccess("full", { ...on, end }), "local");
  assert.equal(effectiveAccess("full", { ...on, end: "finished" }), "full");
  assert.equal(effectiveAccess("none", on), "none");
  for (const access of ["local", "full"] as const)
    assert.equal(effectiveAccess(access, { ...on, enabled: false }), "none");
});
