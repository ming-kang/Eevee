import assert from "node:assert/strict";
import test from "node:test";
import {
  broadDirectory,
  directoryTitle,
  envRowsFromRecord,
  pasteEnvRows,
  projectEnvFromRows,
  workspaceEdits,
  workspaceRows,
} from "./fields.ts";

test("workspace changes never silently inherit the identity of a different folder", () => {
  const current = { key: "ws-abc", path: "D:\\repo", binding: 3 } as const;
  const [row] = workspaceRows([current]);
  assert.ok(row);
  assert.deepEqual(workspaceEdits([row]).roots, [{ key: current.key, path: current.path }]);
  const changed = { ...row, value: " D:\\other " };
  assert.ok(workspaceEdits([changed]).issues[0]);
  assert.deepEqual(workspaceEdits([{ ...changed, choice: "move" }]).roots, [
    { key: current.key, path: "D:\\other" },
  ]);
  assert.deepEqual(workspaceEdits([{ ...changed, choice: "replace" }]).roots, [
    { path: "D:\\other" },
  ]);
  assert.ok(workspaceEdits([row, { id: 2, value: current.path }]).issues[2]);
  assert.deepEqual(workspaceRows([]), []);
  assert.deepEqual(workspaceEdits([]), { roots: [], issues: {} });
  assert.deepEqual(workspaceEdits(workspaceRows()), { roots: [], issues: {} });
  assert.ok(
    workspaceEdits([
      { ...row, value: "" },
      { id: 2, value: "/other" },
    ]).issues[0],
  );
  assert.equal(directoryTitle("D:\\projects\\资料\\"), "资料");
  assert.equal(directoryTitle("/mnt/work/"), "work");
  assert.equal(broadDirectory("/home/aster"), true);
  assert.equal(broadDirectory("D:\\Users\\aster"), true);
  assert.equal(broadDirectory("/mnt/work"), false);
});

test("environment values round trip including empty strings, whitespace and own prototype keys", () => {
  const original = { A: "  ", B: "", ["__proto__"]: "local", constructor: "test" };
  assert.deepEqual(projectEnvFromRows(envRowsFromRecord(original)), { env: original });
  const rows = envRowsFromRecord({ A: "1" });
  for (const name of ["A", "_bad.name", "", "A-B", "0prefix"]) {
    const result = projectEnvFromRows([...rows, { id: 2, name, value: "private" }], "en");
    assert.ok("issue" in result);
    assert.equal(result.issue.rowId, 2);
    assert.doesNotMatch(result.issue.message, /private/);
  }
});

test("paste merges .env assignments, keeping other rows and respecting quoted comments", () => {
  const rows = envRowsFromRecord({ A: "1", B: "2", "": "" });
  const pasted = pasteEnvRows(rows, 2, 'export A="line\\n#hash"\r\n# comment\nC=3 # note\nD=');
  assert.ok(pasted);
  assert.deepEqual(projectEnvFromRows(pasted), {
    env: { A: "line\n#hash", B: "2", C: "3", D: "" },
  });
  assert.equal(pasteEnvRows(rows, 2, "name"), undefined);
});
