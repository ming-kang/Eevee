import assert from "node:assert/strict";
import { test } from "node:test";
import { filterCommands, filterQuickOpen, type QuickOpenCandidate } from "./command-palette.ts";

const commands = [
  { group: "Projects", label: "UI Overhaul" },
  { group: "Navigate", label: "Documents" },
  { group: "Navigate", label: "看板", keywords: "Board" },
  { group: "Appearance", label: "Switch theme: Slate" },
];

test("blank queries preserve grouping and command order", () => {
  assert.deepEqual(filterCommands(commands, "   "), commands);
});

test("matches substrings, ordered fuzzy characters, and group plus label", () => {
  assert.deepEqual(filterCommands(commands, "  tHeMe slatE "), [commands[3]]);
  assert.deepEqual(filterCommands(commands, "nav dcmnts"), [commands[1]]);
  assert.deepEqual(filterCommands(commands, "tnemucod"), []);
});

test("searches localized labels and command aliases", () => {
  assert.deepEqual(filterCommands(commands, "看板"), [commands[2]]);
  assert.deepEqual(filterCommands(commands, "board"), [commands[2]]);
});

const quickOpenItems: QuickOpenCandidate[] = [
  { kind: "file", name: "documents.tsx", path: "apps/web/src/documents.tsx" },
  { kind: "file", name: "app.tsx", path: "apps/web/src/app.tsx" },
  { kind: "file", name: "http-routes.ts", path: "packages/engine/src/http-routes.ts" },
  { kind: "file", name: "workspace-files.ts", path: "packages/engine/src/workspace-files.ts" },
  { kind: "note", name: "Release Notes" },
  { kind: "note", name: "Architecture" },
];

test("quick open preserves order on blank query and ranks exact, prefix, and path matches", () => {
  assert.deepEqual(filterQuickOpen(quickOpenItems, "  "), quickOpenItems);
  assert.deepEqual(
    filterQuickOpen(quickOpenItems, "app.tsx").map((item) => item.name),
    ["app.tsx", "documents.tsx"],
  );
  assert.deepEqual(
    filterQuickOpen(quickOpenItems, "engine routes").map((item) => item.name),
    ["http-routes.ts"],
  );
  assert.deepEqual(
    filterQuickOpen(quickOpenItems, "doc").map((item) => item.name),
    ["documents.tsx"],
  );
  assert.equal(filterQuickOpen(quickOpenItems, "rel nt")[0]?.name, "Release Notes");
});

test("quick open normalizes Windows backslashes and ranks filename prefix ahead of path match", () => {
  const items: QuickOpenCandidate[] = [
    { kind: "file", name: "index.ts", path: "src/app/index.ts" },
    { kind: "file", name: "app.tsx", path: "src/app.tsx" },
  ];
  assert.deepEqual(
    filterQuickOpen(items, "app").map((item) => item.name),
    ["app.tsx", "index.ts"],
  );
  assert.deepEqual(
    filterQuickOpen(items, "src\\app\\index").map((item) => item.name),
    ["index.ts"],
  );
});
