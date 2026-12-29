import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, QuestionId } from "@eevee/protocol";
import { notifyProjectRemoved } from "../store/project-removal.ts";
import { emptyDraft } from "./answers.ts";
import { readDrafts, saveDrafts } from "./drafts.ts";

const one = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const two = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39f");
const first = QuestionId.from(1);
const second = QuestionId.from(2);

test("pending answer fields survive reopening and project switches, with exact cleanup", () => {
  const answers = [
    emptyDraft(),
    { selected: ["A", "B"], custom: "C", includeCustom: true, note: "D" },
  ];
  saveDrafts(one, first, answers);
  saveDrafts(one, second, [{ ...emptyDraft(), custom: "same project" }]);
  saveDrafts(two, first, [{ ...emptyDraft(), custom: "another project" }]);
  assert.deepEqual(readDrafts(one, first), answers);
  saveDrafts(one, first, []);
  assert.deepEqual(readDrafts(one, first), []);
  assert.equal(readDrafts(one, second)[0]?.custom, "same project");
  notifyProjectRemoved(one);
  assert.deepEqual(readDrafts(one, second), []);
  assert.equal(readDrafts(two, first)[0]?.custom, "another project");
  notifyProjectRemoved(two);
});
