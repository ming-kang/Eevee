import assert from "node:assert/strict";
import { test } from "node:test";
import { directoryBreadcrumbs, filterDirectories } from "./directory-browser-core.ts";

test("builds breadcrumbs without splitting POSIX backslashes or Windows drive and share roots", () => {
  assert.deepEqual(
    directoryBreadcrumbs("/home/dev/a\\b").map(({ path }) => path),
    ["/", "/home", "/home/dev", "/home/dev/a\\b"],
  );
  assert.deepEqual(
    directoryBreadcrumbs("C:\\Projects\\Eevee").map(({ path }) => path),
    ["C:\\", "C:\\Projects", "C:\\Projects\\Eevee"],
  );
  assert.deepEqual(
    directoryBreadcrumbs("D:/workspaces").map(({ path }) => path),
    ["D:/", "D:/workspaces"],
  );
  assert.deepEqual(
    directoryBreadcrumbs("\\\\server\\share\\folder").map(({ path }) => path),
    ["\\\\server\\share\\", "\\\\server\\share\\folder"],
  );
});

test("filters case-insensitively while preserving the entry metadata and order", () => {
  const repo = { name: "Eevee", path: "/Eevee", git: true };
  const docs = { name: "Docs", path: "/Docs" };
  assert.deepEqual(filterDirectories([repo, docs], " EE "), [repo]);
  assert.deepEqual(filterDirectories([repo, docs], " "), [repo, docs]);
  assert.deepEqual(filterDirectories([repo, docs], "unmatched"), []);
});
