import assert from "node:assert/strict";
import test from "node:test";
import { projectA, projectB } from "../test-projects.ts";
import { createBlockState } from "./block-state.ts";
import { blockId, createSavedStates, SAVED_STATE_KEY } from "./saved-state.ts";

function memory(saved?: string) {
  const items = new Map(saved === undefined ? [] : [[SAVED_STATE_KEY, saved]]);
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}
const id = (key: string, index = 0) => blockId(projectA, key, index);
const changes = (values: Record<string, unknown>, ...typed: string[]) => ({
  values,
  typed: new Set(typed),
});

test("a reload restores what the user changed, except typed text", () => {
  const storage = memory();
  const states = createSavedStates(() => storage);
  states.write(id("1:0"), changes({ plan: "b", note: "secret" }, "note"));
  states.flush();
  assert.deepEqual(states.read(id("1:0"))?.values, { plan: "b", note: "secret" });
  assert.doesNotMatch(storage.items.get(SAVED_STATE_KEY) ?? "", /secret/);
  assert.deepEqual(createSavedStates(() => storage).read(id("1:0"))?.values, { plan: "b" });
});

test("another window keeps its own values", () => {
  const [one, two] = [memory(), memory()];
  const states = createSavedStates(() => one);
  states.write(id("1:0"), changes({ plan: "b" }));
  states.flush();
  assert.equal(createSavedStates(() => two).read(id("1:0")), undefined);
});

test("a later interaction can use an edited draft without persisting a copy", () => {
  const storage = memory();
  const states = createSavedStates(() => storage);
  const key = id("1:0");
  const editor = createBlockState();
  editor.set("tab", "edit");
  editor.typing(() => editor.set("after", "unsent text"));
  states.write(key, editor.changes());
  const revisited = createBlockState(states.read(key));
  revisited.init("tab", "first", () => "changes");
  revisited.init("after", "second", () => "");
  revisited.set("review", { paragraphs: [revisited.get("after")] });
  states.write(key, revisited.changes());
  states.flush();
  assert.deepEqual(states.read(key)?.values.review, { paragraphs: ["unsent text"] });
  const reload = () => createSavedStates(() => storage).read(key)?.values;
  assert.deepEqual(reload(), { tab: "edit" });
  revisited.reset();
  revisited.set("tab", "original");
  states.write(key, revisited.changes());
  states.flush();
  assert.deepEqual(reload(), { tab: "original" });
});

test("a reset block leaves nothing behind", () => {
  const storage = memory();
  const states = createSavedStates(() => storage);
  states.write(id("1:0"), changes({ plan: "b" }));
  states.write(id("1:0"), changes({}));
  states.flush();
  assert.equal(states.read(id("1:0")), undefined);
  assert.equal(storage.items.size, 0);
});

test("the least recently changed block leaves first, and size is bounded", () => {
  const storage = memory();
  const states = createSavedStates(() => storage, { blocks: 3, totalChars: 3_000 });
  for (const key of ["1:0", "2:0", "1:0", "3:0", "4:0"]) states.write(id(key), changes({ x: key }));
  assert.deepEqual(
    ["1:0", "2:0", "3:0", "4:0"].map((key) => states.read(id(key)) !== undefined),
    [true, false, true, true],
  );
  states.write(id("5:0"), changes({ x: "x".repeat(5_000) }));
  for (const key of ["6:0", "7:0"]) states.write(id(key), changes({ x: "y".repeat(1_600) }));
  states.flush();
  const again = createSavedStates(() => storage);
  assert.deepEqual(
    ["5:0", "6:0", "7:0"].map((key) => again.read(id(key)) !== undefined),
    [false, false, true],
  );
});

test("only values that survive JSON are saved", () => {
  const storage = memory();
  const states = createSavedStates(() => storage);
  states.write(id("1:0"), changes({ bad: Number.NaN, gone: undefined, ok: [1, "二", null] }));
  states.flush();
  assert.equal(
    storage.items.get(SAVED_STATE_KEY),
    JSON.stringify([[id("1:0"), { ok: [1, "二", null] }]]),
  );
});

test("damaged, full or blocked storage is not an error", () => {
  for (const saved of ["{", "null", "7", '{"a":1}', "[1,[2],[3,4],[null,{}]]"])
    assert.equal(createSavedStates(() => memory(saved)).read("3"), undefined, saved);
  const full = {
    ...memory(),
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  for (const storage of [full, undefined]) {
    const states = createSavedStates(() => storage);
    states.write(id("1:0"), changes({ x: 1 }));
    states.flush();
    assert.deepEqual(states.read(id("1:0"))?.values, { x: 1 });
  }
});

test("a removed project is forgotten", () => {
  const states = createSavedStates(() => undefined);
  const other = blockId(projectB, "1:0", 0);
  states.write(id("1:0"), changes({ x: 1 }));
  states.write(other, changes({ x: 1 }));
  states.forgetProject(projectA);
  assert.deepEqual([states.read(id("1:0")), states.read(other)?.values], [undefined, { x: 1 }]);
});
