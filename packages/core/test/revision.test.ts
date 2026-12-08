import assert from "node:assert/strict";
import { test } from "node:test";
import { ProjectError } from "../src/errors.ts";
import { assertExpectedRevision, bumpRevision, withRevision } from "../src/revision.ts";

test("legacy records default to revision 1 and mutations bump the revision", () => {
  const legacy: { id: string; updatedAt: number; revision?: number } = { id: "n", updatedAt: 1 };
  assert.equal(withRevision(legacy).revision, 1);
  bumpRevision(legacy, 5);
  assert.deepEqual(legacy, { id: "n", updatedAt: 5, revision: 2 });
});

test("expected revisions are optional, pass when fresh, and conflict with the current document when stale", () => {
  const note = { id: "n", revision: 3 };
  assertExpectedRevision("Note", note, undefined);
  assertExpectedRevision("Note", note, 3);
  assert.throws(
    () => assertExpectedRevision("Note", note, 2),
    (error: unknown) =>
      error instanceof ProjectError &&
      error.code === "revision_conflict" &&
      error.currentRevision === 3 &&
      (error.current as { revision: number }).revision === 3,
  );
});
