import assert from "node:assert/strict";
import { test } from "node:test";
import { resetKeysChanged } from "./panel-reset.ts";

test("panel reset compares project and tab keys by value, not array reference", () => {
  assert.equal(resetKeysChanged(["project", "file"], ["project", "file"]), false);
  assert.equal(resetKeysChanged(["project", "file"], ["project", "board"]), true);
  assert.equal(resetKeysChanged(["project", "file"], ["another project", "file"]), true);
  assert.equal(resetKeysChanged(["project"], undefined), true);
  assert.equal(resetKeysChanged(undefined, []), false);
});
