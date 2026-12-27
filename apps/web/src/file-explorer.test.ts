import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("file-explorer.tsx", import.meta.url), "utf8");

test("file search hides the loaded tree instead of replacing it with server results or loading", () => {
  const viewport = source.slice(source.indexOf('className="file-tree-viewport"'));
  const results = viewport.indexOf("{rankedFiles ?");
  const tree = viewport.slice(0, results);
  assert.ok(results > 0);
  assert.match(source, /const hideTree = noSearchMatches \|\| Boolean\(rankedFiles\)/);
  assert.match(tree, /className="file-tree-host"\s+hidden=\{hideTree\}/);
  assert.match(tree, /<PierreFileTree\s[^>]*key=\{expansionKey\}/);
  assert.doesNotMatch(tree, /pendingSearch/);
});

test("only focus inside the disappearing tree returns to the file search input", () => {
  const hide = source.indexOf(
    "if (hideTree && treeHost.current?.contains(document.activeElement))",
  );
  const focus = source.indexOf("getElementById(FILE_SEARCH_ID)?.focus");
  assert.ok(hide > 0 && focus > hide && focus < source.indexOf("}, [hideTree])"));
});

test("search and keyboard navigation skip the expansion scan while filtering the tree", () => {
  const tree = readFileSync(new URL("pierre-file-tree.tsx", import.meta.url), "utf8");
  const notify = tree.slice(tree.indexOf("const notifyAndPersist"));
  const scan = notify.indexOf("visibleDirectories(model)");
  assert.ok(scan > 0);
  assert.match(notify.slice(0, scan), /if \(searchQueryRef\.current\) return;/);
});
