import assert from "node:assert/strict";
import test from "node:test";
import {
  addFiles,
  address,
  broad,
  crumbs,
  fileCursor,
  mergePage,
  pickerLabels,
  verifyFiles,
  visit,
} from "./picker-model.ts";

const one = { kind: "file" as const, name: "a", size: 42, modifiedAt: 11, path: "/foo/a" };
const two = { ...one, path: "/bar/a" };

test("recent directories and selected files distinguish matching names across roots", () => {
  assert.deepEqual(pickerLabels([one, two]), ["foo/a", "bar/a"]);
  assert.deepEqual(
    pickerLabels([{ path: "C:\\east\\repo" }, { path: "D:\\west\\repo" }, { path: "D:\\docs" }]),
    ["east/repo", "west/repo", "docs"],
  );
  assert.deepEqual(pickerLabels([{ path: "/root/a\\b" }]), ["a\\b"]);
});

test("a typed file outside the loaded page must not activate an unrelated first row", () => {
  assert.equal(fileCursor([one], two), -1);
  assert.equal(fileCursor([one, two], two), 1);
});

test("local file selection spans directories and is re-inspected in order before confirmation", async () => {
  const files = addFiles(addFiles([], [one]), [
    two,
    one,
    { path: "/folder", name: "folder", kind: "directory" },
  ]);
  assert.deepEqual(
    files.map((f) => f.path),
    [one.path, two.path],
  );
  const calls: string[] = [];
  const controller = new AbortController();
  const result = await verifyFiles(
    files,
    async (path) => {
      calls.push(path);
      return path === one.path ? one : two;
    },
    "changed",
    controller.signal,
  );
  assert.deepEqual(calls, [one.path, two.path]);
  assert.deepEqual(result, files);
  for (const invalid of [undefined, { ...one, size: 6 }, { ...one, modifiedAt: 123 }, two])
    await assert.rejects(
      verifyFiles(files, async () => invalid, "changed", controller.signal),
      /changed/,
    );
  controller.abort();
  await assert.rejects(
    verifyFiles(files, async () => one, "changed", controller.signal),
    { name: "AbortError" },
  );
});

test("cross-platform path bar and breadcrumbs preserve drives, home and shares", () => {
  assert.equal(address('"README.md"', "D:\\repo"), "D:\\repo\\README.md");
  assert.equal(address("/root", "D:\\repo"), "D:/root");
  assert.equal(address("~/docs", "/var/tmp"), "~/docs");
  assert.equal(address("../a", "/home/demo"), "/home/demo/../a");
  assert.deepEqual(
    crumbs("\\\\host\\data\\repo\\app").map((x) => x.path),
    ["\\\\host\\data\\", "\\\\host\\data\\repo", "\\\\host\\data\\repo\\app"],
  );
  assert.deepEqual(
    crumbs("/tmp/repo").map((x) => x.path),
    ["/", "/tmp", "/tmp/repo"],
  );
  assert.ok(broad("C:\\Users\\tester", []));
  assert.ok(broad("/home/one", []));
  assert.ok(!broad("/home/one/project", []));
});

test("history branches after back and paging deduplicates without breaking server offsets", () => {
  const first = { current: "/a", back: [], forward: [] };
  const next = visit(first, "/b");
  const back = visit(next, "/a", "back");
  assert.deepEqual(visit(back, "/b", "forward"), next);
  assert.deepEqual(visit(back, "/c").forward, []);
  const page = {
    resolvedDir: "/",
    parentDir: null,
    exactDirectory: "/",
    roots: [],
    entries: [one],
    more: true,
  };
  const second = mergePage(mergePage(undefined, page, 0), { ...page, entries: [one, two] }, 1);
  assert.deepEqual(second.entries, [one, two]);
  assert.equal(second.next, 3);
});
