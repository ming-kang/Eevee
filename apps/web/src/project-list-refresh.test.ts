import assert from "node:assert/strict";
import { test } from "node:test";
import { ProjectId, workspaceKey } from "@eevee/protocol";
import {
  knownItems,
  noticeWorkspaces,
  onProjectsRefresh,
  setShownProjects,
} from "./project-list-refresh.ts";

const id = ProjectId.parse("p-00000000-0000-4000-8000-000000000001");
const [app, docs, added] = ["/work/app", "/work/docs", "/work/added"].map((root) => ({
  workspace: workspaceKey(root),
  path: "note.md",
}));

test("a file in a folder this page doesn't know is left out and the project list reloads", () => {
  assert.ok(app && docs && added);
  const shown = ["/work/app", "/work/docs"];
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
