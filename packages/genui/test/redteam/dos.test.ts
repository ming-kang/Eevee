import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CATALOG, compile, createStateStore, LIMITS, render } from "../../src/index.ts";
import { CASES } from "./cases.ts";
import type { Measurement } from "./probe.ts";
import { scan } from "./scan.ts";

// Real costs stay under 100 ms; the limit leaves room for a loaded machine.
const LIMIT_MS = 1_000;

describe("hostile programs", () => {
  it("stay small and end quickly", () => {
    const probe = fileURLToPath(new URL("probe.ts", import.meta.url));
    const child = spawnSync(process.execPath, ["--max-old-space-size=512", probe], {
      encoding: "utf8",
      timeout: 60_000,
    });
    const results = child.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Measurement);
    const names = Object.keys(CASES);
    assert.equal(results.length, names.length, `${names[results.length]} did not finish`);
    for (const result of results) {
      const at = JSON.stringify(result);
      assert.ok((CASES[result.name]?.source.length ?? 0) <= LIMITS.sourceChars, at);
      const { compileMs, renderMs, eventMs, persistMs } = result;
      assert.ok(Math.max(compileMs, renderMs, eventMs, persistMs) < LIMIT_MS, at);
      assert.ok(result.nodes <= LIMITS.elements + 1, at);
      assert.ok(result.persistChars < 1_000_000, at);
      assert.ok(result.messageChars <= LIMITS.diagnostics * (LIMITS.messageChars + 3), at);
    }
  });
});

describe("accounting", () => {
  it("no built-in refunds steps, stops counting, or runs long before the budget ends", () => {
    const capMs = LIMIT_MS / 5;
    const found = scan(capMs).filter(({ refund, ms }) => refund || ms >= capMs);
    assert.deepEqual(found, []);
  });

  it("keeps each step short while a hostile block streams in", () => {
    const host = { useTicket: () => null, draft() {}, open() {}, copy() {} };
    for (const name of [
      "parseContainers",
      "parseTags",
      "failures",
      "sharedNulls",
      "parseDeclarations",
    ]) {
      const source = CASES[name]?.source ?? "";
      const lastLine = source.slice(source.lastIndexOf("\n") + 1);
      const text = source.length > 20_000 ? source : `${source}\n${lastLine}`;
      const state = createStateStore();
      const step = Math.max(40, Math.floor(text.length / 60));
      const start = performance.now();
      let steps = 0;
      for (let end = step; end < text.length + step; end += step) {
        const program = compile(text.slice(0, end), { partial: true });
        render(program, { state, host, catalog: CATALOG });
        steps += 1;
      }
      assert.ok((performance.now() - start) / steps < LIMIT_MS / 2, name);
    }
  });
});
