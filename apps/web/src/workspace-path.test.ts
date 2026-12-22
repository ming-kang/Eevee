import assert from "node:assert/strict";
import { test } from "node:test";
import { workspacePath } from "./workspace-path.ts";

test("a copied path uses the workspace’s own separator", () => {
  assert.equal(workspacePath("C:\\code\\app", "src/main.ts"), "C:\\code\\app\\src\\main.ts");
  assert.equal(workspacePath("\\\\host\\share", "a/b.md"), "\\\\host\\share\\a\\b.md");
  assert.equal(workspacePath("D:\\", "a.md"), "D:\\a.md");
  assert.equal(workspacePath("/home/me/app", "src/main.ts"), "/home/me/app/src/main.ts");
  assert.equal(workspacePath("/", "etc/hosts"), "/etc/hosts");
});
