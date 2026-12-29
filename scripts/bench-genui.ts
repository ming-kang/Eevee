import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  absentTicket,
  CATALOG,
  compile,
  createCompiler,
  createStateStore,
  type Program,
  REPLACEMENTS,
  render,
} from "../packages/genui/src/index.ts";

const corpus = new URL("../packages/genui/test/corpus/", import.meta.url);
const sources = readdirSync(corpus)
  .filter((name) => name.endsWith(".genui"))
  .sort()
  .map((name) => readFileSync(new URL(name, corpus), "utf8").replaceAll("\r\n", "\n"));
const host = {
  useTicket: (id: string) => absentTicket(id, "loading"),
  copy() {},
  draft() {},
  open() {},
};

function once(incremental: boolean) {
  let chunks = 0;
  let evaluations = 0;
  const start = performance.now();
  for (const source of sources) {
    const next = incremental ? createCompiler({ preview: true }) : compile;
    const options = {
      state: createStateStore(),
      host,
      catalog: CATALOG,
      replacements: REPLACEMENTS,
    };
    let previous: Program | undefined;
    const step = 16;
    for (let end = step; end < source.length + step; end += step) {
      const program = next(source.slice(0, end), { partial: end < source.length });
      chunks++;
      if (previous === program) continue;
      render(program, options);
      evaluations++;
      previous = program;
    }
  }
  return { ms: performance.now() - start, chunks, evaluations };
}

console.log(`${sources.length} blocks, 16 UTF-16 code units per update, median of seven runs`);
const samples = {
  fresh: [] as ReturnType<typeof once>[],
  preview: [] as ReturnType<typeof once>[],
};
for (let i = 0; i <= 7; i++) {
  for (const incremental of [i % 2 === 0, i % 2 !== 0]) {
    const result = once(incremental);
    if (i) samples[incremental ? "preview" : "fresh"].push(result);
  }
}
for (const [name, values] of Object.entries(samples)) {
  const median = values.sort((a, b) => a.ms - b.ms)[3];
  assert.ok(median);
  const { evaluations, chunks, ms } = median;
  console.log(`${name}  ${evaluations} evaluations / ${chunks} updates in ${ms.toFixed(1)} ms`);
}

if (process.argv.includes("--verify")) {
  let prefixes = 0;
  for (const source of sources) {
    const next = createCompiler();
    const preview = createCompiler({ preview: true });
    const options = { partial: true };
    for (let i = 0; i <= source.length; i++) {
      const code = source.slice(0, i);
      const fresh = compile(code, options);
      assert.deepEqual(next(code, options), fresh);
      const live = preview(code, options);
      assert.deepEqual({ ...live, source: code, pending: fresh.pending }, fresh);
      prefixes++;
    }
    assert.deepEqual(next(source), compile(source));
    assert.deepEqual(preview(source), compile(source));
  }
  console.log(`${prefixes} prefixes and ${sources.length} closed blocks passed.`);
}
