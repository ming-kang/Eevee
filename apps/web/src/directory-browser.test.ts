import assert from "node:assert/strict";
import test from "node:test";
import {
  addFiles,
  confirmFiles,
  mergeDirectoryPage,
  pickerAddress,
  pickerTarget,
  travel,
} from "./directory-browser-core.ts";

const first = {
  name: "large.zip",
  path: "/a/large.zip",
  kind: "file" as const,
  size: 5 * 1024 ** 3,
  modifiedAt: 1,
};
const second = { ...first, path: "/b/large.zip" };

test("a missing address or an exact file cannot confirm the fallback directory", () => {
  assert.equal(pickerTarget({ resolvedDir: "/a", exactDirectory: null }), undefined);
  assert.equal(pickerTarget({ resolvedDir: "/a", exactDirectory: "/a" }), "/a");
  assert.equal(pickerTarget({ resolvedDir: "/a", exactDirectory: "/a" }, "/a/child"), "/a/child");
  assert.equal(pickerAddress(' "D:\\work\\a" ', "E:\\home"), "D:\\work\\a");
  assert.equal(pickerAddress("../a", "/tmp/home"), "/tmp/home/../a");
  assert.equal(pickerAddress("  ", "/tmp/home"), undefined);
});

test("root-relative Windows addresses stay on the displayed drive or share", () => {
  assert.equal(pickerAddress("\\docs", "W:\\home"), "W:\\docs");
  assert.equal(pickerAddress("/docs", "W:\\home"), "W:/docs");
  assert.equal(pickerAddress("\\docs", "\\\\server\\share\\home"), "\\\\server\\share\\docs");
  assert.equal(pickerAddress("\\\\server\\share", "W:\\home"), "\\\\server\\share");
  assert.equal(pickerAddress("/docs", "/home"), "/docs");
});

test("pagination replaces filtered results and counts each returned row even if files moved between pages", () => {
  const a = { name: "a", path: "/a" },
    b = { name: "b", path: "/b" };
  const start = mergeDirectoryPage([], [a, b], 0);
  const changed = { ...b, git: true };
  const more = mergeDirectoryPage(
    start.entries,
    [changed, { name: "c", path: "/c" }],
    start.nextOffset,
  );
  assert.deepEqual(more.entries, [a, changed, { name: "c", path: "/c" }]);
  assert.equal(more.nextOffset, 4);
  assert.deepEqual(mergeDirectoryPage(more.entries, [a], 0), { entries: [a], nextOffset: 1 });
});

test("history keeps the resolved home, drops forward locations when branching", () => {
  const home = travel({ past: [], future: [], current: "" }, "/home/test");
  const child = travel(home, "/home/test/child");
  const back = travel(child, "/home/test", "back");
  assert.deepEqual(travel(back, "/home/test/child", "forward"), child);
  assert.deepEqual(travel(back, "/work"), { current: "/work", past: ["/home/test"], future: [] });
});

test("range selection skips folders, preserves same-name files across folders and only commits metadata", async () => {
  const files = addFiles([first], [{ name: "a", path: "/a" }, second, second]);
  assert.deepEqual(
    files.map((file) => file.path),
    [first.path, second.path],
  );
  const confirmed = await confirmFiles(files, async (path) =>
    path === first.path ? first : { ...second, modifiedAt: 3 },
  );
  assert.deepEqual(confirmed, [
    { name: first.name, path: first.path, size: first.size, modifiedAt: 1 },
    { name: second.name, path: second.path, size: second.size, modifiedAt: 3 },
  ]);
  await assert.rejects(
    confirmFiles(files, async (path) => (path === first.path ? first : undefined)),
  );
  assert.equal(files.length, 2);
});
