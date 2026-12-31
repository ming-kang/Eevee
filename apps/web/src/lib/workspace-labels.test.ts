import assert from "node:assert/strict";
import test from "node:test";
import { projectFileRoots } from "@eevee/protocol";
import { rootLabels, WORK_ROOT_KEY } from "./workspace-labels.ts";

test("project work root gets a localized label distinct from external root names", () => {
  const roots = projectFileRoots({
    workDir: "/state/work",
    workspaces: [
      { key: "ws-1", path: "/code/work", binding: 1 },
      { key: "ws-2", path: "/code/other", binding: 1 },
    ],
  });
  assert.deepEqual(roots.at(-1), { key: "work", path: "/state/work", binding: 1 });
  const names = rootLabels(roots, "项目文件");
  assert.equal(names.get(WORK_ROOT_KEY), "项目文件");
  assert.equal(names.get("ws-1"), "work");
  assert.equal(names.get("ws-2"), "other");
  const onlyWork = rootLabels(
    projectFileRoots({ workDir: "/state/work", workspaces: [] }),
    "Project files",
  );
  assert.equal(onlyWork.get("work"), "Project files");
  assert.equal(onlyWork.size, 1);
});
