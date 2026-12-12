import assert from "node:assert/strict";
import { test } from "node:test";
import { filterCommands, filterQuickOpen, type QuickOpenCandidate } from "./command-palette.ts";
import { shortcutLabel } from "./global-commands-core.ts";

const commands = [
  { group: "Projects", label: "UI Overhaul" },
  { group: "Navigate", label: "Documents" },
  { group: "Navigate", label: "黑板", keywords: "Board" },
  { group: "Appearance", label: "Switch theme: Slate" },
];

test("blank queries preserve grouping and command order", () => {
  assert.deepEqual(filterCommands(commands, "   "), commands);
});

test("each group appears once, at its first position", () => {
  const scattered = [
    { group: "Navigate", label: "Router" },
    { group: "Router", label: "Compact conversation" },
    { group: "Navigate", label: "Today" },
  ];
  assert.deepEqual(
    filterCommands(scattered, "").map((item) => item.label),
    ["Router", "Today", "Compact conversation"],
  );
});

test("matches substrings, ordered fuzzy characters, and group plus label", () => {
  assert.deepEqual(filterCommands(commands, "  tHeMe slatE "), [commands[3]]);
  assert.deepEqual(filterCommands(commands, "nav dcmnts"), [commands[1]]);
  assert.deepEqual(filterCommands(commands, "tnemucod"), []);
});

test("searches localized labels and command aliases", () => {
  assert.deepEqual(filterCommands(commands, "黑板"), [commands[2]]);
  assert.deepEqual(filterCommands(commands, "board"), [commands[2]]);
});

const quickOpenItems: QuickOpenCandidate[] = [
  { kind: "file", name: "documents.tsx", path: "apps/web/src/documents.tsx" },
  { kind: "file", name: "app.tsx", path: "apps/web/src/app.tsx" },
  { kind: "file", name: "http-routes.ts", path: "packages/engine/src/http-routes.ts" },
  { kind: "file", name: "workspace-files.ts", path: "packages/engine/src/workspace-files.ts" },
  { kind: "today", name: "2026-12-11" },
  { kind: "today", name: "2026-12-10" },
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
  assert.equal(filterQuickOpen(quickOpenItems, "12-11")[0]?.name, "2026-12-11");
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

test("shortcut labels use the platform's modifier names", () => {
  assert.equal(shortcutLabel("Mod+Shift+B", false), "Ctrl+Shift+B");
  assert.equal(shortcutLabel("Alt+1 / 2 / 3", false), "Alt+1 / 2 / 3");
  assert.equal(shortcutLabel("Mod+Shift+B", true), "⌘⇧B");
  assert.equal(shortcutLabel("Mod+Alt+B", true), "⌘⌥B");
  assert.equal(shortcutLabel("Esc", true), "Esc");
});
