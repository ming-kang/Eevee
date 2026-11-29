import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  DEFAULT_MASCOT,
  EEVEELUTIONS,
  getMascot,
  handleMascotStorageEvent,
  MASCOT_STORAGE_KEY,
  onMascotChange,
  parseMascot,
  readStoredMascot,
  resetMascotState,
  setGlobalMascot,
  workerMascot,
} from "../src/lib/mascot.ts";

afterEach(() => {
  resetMascotState();
});

test("parseMascot accepts eeveelutions and falls back to default", () => {
  for (const id of EEVEELUTIONS) {
    assert.equal(parseMascot(id), id);
  }
  assert.equal(parseMascot(" umbreon "), "umbreon");
  assert.equal(parseMascot("pikachu"), DEFAULT_MASCOT);
  assert.equal(parseMascot(""), DEFAULT_MASCOT);
  assert.equal(parseMascot(null), DEFAULT_MASCOT);
  assert.equal(parseMascot(undefined), DEFAULT_MASCOT);
});

test("readStoredMascot reads from storage and tolerates bad values", () => {
  const stored = new Map<string, string>([[MASCOT_STORAGE_KEY, "umbreon"]]);
  const storage = { getItem: (k: string) => stored.get(k) ?? null };
  assert.equal(readStoredMascot(storage), "umbreon");

  stored.set(MASCOT_STORAGE_KEY, "missingno");
  assert.equal(readStoredMascot(storage), DEFAULT_MASCOT);

  stored.clear();
  assert.equal(readStoredMascot(storage), DEFAULT_MASCOT);
});

test("workerMascot is deterministic and never returns the project mascot", () => {
  for (const mascot of EEVEELUTIONS) {
    for (const workerId of ["w1", "w2", "w3", "w42", "abc-123"]) {
      const assigned = workerMascot(workerId, mascot);
      assert.notEqual(assigned, mascot);
      assert.ok((EEVEELUTIONS as readonly string[]).includes(assigned));
      assert.equal(workerMascot(workerId, mascot), assigned);
    }
  }
});

test("setGlobalMascot updates current mascot and notifies listeners", () => {
  const seen: string[] = [];
  const off = onMascotChange((next) => seen.push(next));

  setGlobalMascot("sylveon");
  assert.equal(getMascot(), "sylveon");
  setGlobalMascot("sylveon");
  setGlobalMascot("jolteon");
  assert.equal(getMascot(), "jolteon");

  assert.deepEqual(seen, ["sylveon", "jolteon"]);
  off();
});

test("handleMascotStorageEvent syncs cross-tab writes and ignores unrelated keys", () => {
  const seen: string[] = [];
  const off = onMascotChange((next) => seen.push(next));

  handleMascotStorageEvent({ key: "other", newValue: "umbreon" });
  handleMascotStorageEvent({ key: MASCOT_STORAGE_KEY, newValue: null });
  assert.equal(getMascot(), DEFAULT_MASCOT);
  assert.deepEqual(seen, []);

  handleMascotStorageEvent({ key: MASCOT_STORAGE_KEY, newValue: " glaceon " });
  assert.equal(getMascot(), "glaceon");
  assert.deepEqual(seen, ["glaceon"]);

  handleMascotStorageEvent({ key: MASCOT_STORAGE_KEY, newValue: "missingno" });
  assert.equal(getMascot(), DEFAULT_MASCOT);
  assert.deepEqual(seen, ["glaceon", DEFAULT_MASCOT]);
  off();
});
