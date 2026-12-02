import assert from "node:assert/strict";
import { test } from "node:test";
import {
  hasWorkspacePath,
  inferProjectNameFromWorkspaces,
  mergeWorkspacePaths,
  promotePrimaryWorkspace,
  resolveQueryPath,
  sameWorkspacePath,
  splitPathBreadcrumbs,
  workspaceFolderName,
} from "../src/lib/workspace-paths.ts";

test("workspace path helpers merge, deduplicate, promote primary, and infer folder names", () => {
  const merged = mergeWorkspacePaths(["/repo/a"], "/repo/b\n/repo/a\n\n/repo/c");
  assert.deepEqual(merged.next, ["/repo/a", "/repo/b", "/repo/c"]);
  assert.equal(merged.added, 2);
  assert.equal(merged.hadDuplicate, true);

  assert.deepEqual(promotePrimaryWorkspace(merged.next, "/repo/c"), [
    "/repo/c",
    "/repo/a",
    "/repo/b",
  ]);
  assert.equal(workspaceFolderName("/home/dev/eevee/"), "eevee");
  assert.equal(workspaceFolderName("C:\\Users\\dev\\Eevee\\"), "Eevee");
  assert.equal(inferProjectNameFromWorkspaces(["/home/dev/eevee"]), "eevee");
  assert.equal(inferProjectNameFromWorkspaces(["/"]), "");
});

test("sameWorkspacePath normalizes Windows drive-letter case, slashes, and trailing separators", () => {
  assert.equal(sameWorkspacePath("C:\\Users\\Asterin\\Eevee\\", "c:/Users/Asterin/Eevee"), true);
  assert.equal(sameWorkspacePath("C:\\", "c:/"), true);
  assert.equal(sameWorkspacePath("C:\\Users\\A", "C:\\Users\\B"), false);
  assert.equal(sameWorkspacePath("/repo/app/", "/repo/app"), true);
  assert.equal(sameWorkspacePath("/", "/"), true);
  assert.equal(sameWorkspacePath("\\\\srv\\share\\proj\\", "\\\\srv\\share\\proj"), true);

  assert.equal(hasWorkspacePath(["C:\\Users\\Asterin\\Eevee"], "c:/Users/Asterin/Eevee/"), true);

  const winMerged = mergeWorkspacePaths(
    ["C:\\Users\\Asterin\\Eevee"],
    "c:/Users/Asterin/Eevee/\nD:\\Work\\Repo",
  );
  assert.deepEqual(winMerged.next, ["C:\\Users\\Asterin\\Eevee", "D:\\Work\\Repo"]);
  assert.equal(winMerged.added, 1);
  assert.equal(winMerged.hadDuplicate, true);

  assert.equal(resolveQueryPath("sub", "C:\\Users\\Asterin"), "C:\\Users\\Asterin\\sub");
  assert.equal(resolveQueryPath("sub", "/home/dev/"), "/home/dev/sub");
  assert.equal(resolveQueryPath("D:\\Other", "C:\\Users\\Asterin"), "D:\\Other");
  assert.equal(resolveQueryPath("", "/home/dev"), "/home/dev");
});

test("splitPathBreadcrumbs parses POSIX, Windows drive, and UNC paths", () => {
  assert.deepEqual(splitPathBreadcrumbs("/home/dev/app"), [
    { label: "/", path: "/" },
    { label: "home", path: "/home" },
    { label: "dev", path: "/home/dev" },
    { label: "app", path: "/home/dev/app" },
  ]);

  assert.deepEqual(splitPathBreadcrumbs("C:\\Users\\Asterin\\Eevee"), [
    { label: "C:", path: "C:\\" },
    { label: "Users", path: "C:\\Users" },
    { label: "Asterin", path: "C:\\Users\\Asterin" },
    { label: "Eevee", path: "C:\\Users\\Asterin\\Eevee" },
  ]);

  assert.deepEqual(splitPathBreadcrumbs("\\\\srv\\share\\proj"), [
    { label: "\\\\srv\\share", path: "\\\\srv\\share" },
    { label: "proj", path: "\\\\srv\\share\\proj" },
  ]);
});
