import assert from "node:assert/strict";
import { test } from "node:test";
import { ProjectId } from "@eevee/protocol";
import {
  knownItems,
  noticeWorkspaces,
  onProjectsRefresh,
  setShownProjects,
  workspaceCacheKey,
} from "./project-list-refresh.ts";
import { roots } from "./workspace-fixture.test-helper.ts";

const id = ProjectId.parse("p-00000000-0000-4000-8000-000000000001");
const [app, docs, added] = roots("/work/app", "/work/docs", "/work/added").map((root) => ({
  workspace: root.key,
  path: "note.md",
}));

test("file suggestions refresh for a new binding or root order", () => {
  const shown = roots("/work/app", "/work/docs");
  const before = workspaceCacheKey(shown);
  assert.equal(workspaceCacheKey(structuredClone(shown)), before);
  assert.notEqual(workspaceCacheKey(shown.toReversed()), before);
  assert.notEqual(workspaceCacheKey(shown.map((root) => ({ ...root, binding: 2 }))), before);
  assert.ok(!before.includes("/work"));
});

test("a file in a folder this page doesn't know is left out and the project list reloads", () => {
  assert.ok(app && docs && added);
  const shown = roots("/work/app", "/work/docs");
  let reloads = 0;
  const stop = onProjectsRefresh(() => reloads++);
  setShownProjects([{ id, workspaces: shown }]);

  assert.deepEqual(knownItems(shown, [docs, added, app]), [docs, app]);
  noticeWorkspaces(id, [docs, app]);
  assert.equal(reloads, 0);
  noticeWorkspaces(id, [docs, added]);
  assert.equal(reloads, 1);

  setShownProjects([]);
  noticeWorkspaces(id, [added]);
  assert.equal(reloads, 1);
  stop();
});
