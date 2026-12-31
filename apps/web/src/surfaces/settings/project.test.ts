import assert from "node:assert/strict";
import test from "node:test";
import { type ProjectDetail, ProjectId } from "@eevee/protocol";
import { basicPatch, projectChanges, projectConflict, projectForm } from "./project.ts";

const project: ProjectDetail = {
  id: ProjectId.parse("p-43e621adb6"),
  title: "Example",
  sharedInstructions: "First",
  workspaceRevision: 1,
  createdAt: 1,
  updatedAt: 1,
  workspaces: [{ key: "ws-1", path: "/start", binding: 1 }],
  workDir: "/state/work",
  env: { LEVEL: "1" },
};
const saved = projectForm(project, "eevee", true);

test("each basic dialog saves only its field, without invalidating pending workspace or environment edits", () => {
  const rename = basicPatch(saved, "title", " New ");
  assert.deepEqual(rename, { title: "New" });
  assert.deepEqual(basicPatch(saved, "title", "  "), {});
  assert.deepEqual(basicPatch(saved, "title", " Example "), {});
  const instructions = basicPatch(saved, "instructions", "  a\nb");
  assert.deepEqual(instructions, { sharedInstructions: "  a\nb" });
  assert.deepEqual(basicPatch(saved, "instructions", ""), { sharedInstructions: null });
  const updated = { ...project, title: "New", sharedInstructions: "  a\nb" };
  const workspaces = projectChanges(
    saved,
    { ...saved, rows: [...saved.rows, { id: 1, value: "/extra" }] },
    "en",
  ).patch;
  const env = projectChanges(
    saved,
    { ...saved, variables: [{ id: 0, name: "LEVEL", value: "2" }] },
    "en",
  ).patch;
  assert.deepEqual(Object.keys(workspaces), ["workspaces"]);
  assert.deepEqual(env, { env: { LEVEL: "2" } });
  assert.equal(projectConflict(saved, workspaces, updated), false);
  assert.equal(projectConflict(saved, env, updated), false);
});

test("external workspaces are optional and the final one can be removed without touching project files", () => {
  const emptyProject = { ...project, workspaces: [] };
  const emptyBase = projectForm(emptyProject, "eevee", true);
  assert.deepEqual(emptyBase.rows, []);
  assert.deepEqual(projectChanges(emptyBase, emptyBase, "en"), {
    patch: {},
    removed: [],
    moved: [],
    valid: true,
  });
  const cleared = projectChanges(saved, { ...saved, rows: [] }, "en");
  assert.deepEqual(cleared.patch, { workspaces: { revision: 1, roots: [] } });
  assert.deepEqual(
    cleared.removed.map((root) => root.key),
    ["ws-1"],
  );
  assert.equal(cleared.moved.length, 0);
  assert.equal(cleared.valid, true);
  assert.equal(projectConflict(saved, cleared.patch, emptyProject), false);
  assert.equal(
    projectConflict(saved, cleared.patch, { ...emptyProject, workspaceRevision: 2 }),
    true,
  );
});

test("field conflict checks compare the opened snapshot, not other concurrent fields", () => {
  const patch = basicPatch(saved, "title", "New");
  assert.equal(
    projectConflict(saved, patch, { ...project, sharedInstructions: "Elsewhere" }),
    false,
  );
  assert.equal(projectConflict(saved, patch, { ...project, title: "Elsewhere" }), true);
  assert.equal(projectConflict(saved, patch, { ...project, title: "New" }), false);
});
