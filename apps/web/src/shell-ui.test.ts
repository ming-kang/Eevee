import assert from "node:assert/strict";
import { test } from "node:test";
import { NoteId } from "@eevee/protocol";
import { filterCommands, filterQuickOpen, type QuickOpenCandidate } from "./command-palette.ts";
import { createEscapeStack } from "./escape-stack.ts";
import {
  clampWidth,
  computeNavMinWidth,
  parseStoredCollapsed,
  parseStoredWidth,
  resolveEffectivePanelWidths,
} from "./layout.ts";

test("navigation minimum includes header chrome, rounds up, and respects viewport caps", () => {
  assert.equal(computeNavMinWidth(0, 1440), 212);
  assert.equal(computeNavMinWidth(197.2, 1440), 326);
  assert.equal(computeNavMinWidth(1000, 1440), 400);
  assert.equal(computeNavMinWidth(1000, 881), 299);
  assert.equal(computeNavMinWidth(1000, 450), 212);
});

const base = {
  viewportWidth: 1440,
  titleWidth: 190,
  navWidth: 252,
  inspectorWidth: 380,
  navCollapsed: false,
  inspectorCollapsed: false,
};

test("effective widths preserve measured defaults, trim inspector first, and honor collapsed panes", () => {
  const { nav, inspector } = resolveEffectivePanelWidths(base);
  assert.equal(nav, 318);
  assert.equal(inspector, 380);
  const prefs = { ...base, viewportWidth: 1201, navWidth: 400, inspectorWidth: 640 };
  const trimmed = resolveEffectivePanelWidths(prefs);
  assert.equal(trimmed.nav, 400);
  assert.equal(trimmed.inspector, 361);
  assert.equal(trimmed.inspectorMax, 361);
  assert.equal(resolveEffectivePanelWidths({ ...prefs, viewportWidth: 1600 }).inspector, 640);
});

test("overlay/mobile panes claim no docked width; widths clamp and malformed prefs use defaults", () => {
  const mobile = resolveEffectivePanelWidths({ ...base, viewportWidth: 880 });
  assert.equal(mobile.nav, 0);
  assert.equal(mobile.inspector, 0);
  assert.equal(clampWidth(152, 212, 400), 212);
  assert.equal(clampWidth(271.7, 212, 400), 272);
  assert.equal(clampWidth(812, 212, 400), 400);
  for (const value of [null, "", "  ", "bad", "Infinity", "-42", "0"])
    assert.equal(parseStoredWidth(value, 380, 300, 640), 380);
  assert.equal(parseStoredWidth("280", 380, 300, 640), 300);
  assert.equal(parseStoredWidth("900", 380, 300, 640), 640);
  assert.equal(parseStoredWidth("406.5", 380, 300, 640), 407);
  assert.equal(parseStoredCollapsed("1"), true);
  for (const value of [null, "", "0", "true"]) assert.equal(parseStoredCollapsed(value), false);
});

const commands = [
  { group: "Projects", label: "UI Overhaul" },
  { group: "Navigate", label: "Documents" },
  { group: "Navigate", label: "Board", keywords: "Board" },
  { group: "Appearance", label: "Switch theme: Slate" },
];

test("command palette preserves order on blank, groups once, and matches fuzzy/group/label/aliases", () => {
  assert.deepEqual(filterCommands(commands, "   "), commands);
  const scattered = [
    { group: "Navigate", label: "Router" },
    { group: "Router", label: "Compact conversation" },
    { group: "Navigate", label: "Notes" },
  ];
  assert.deepEqual(
    filterCommands(scattered, "").map((i) => i.label),
    ["Router", "Notes", "Compact conversation"],
  );
  assert.deepEqual(filterCommands(commands, "  tHeMe slatE "), [commands[3]]);
  assert.deepEqual(filterCommands(commands, "nav dcmnts"), [commands[1]]);
  assert.deepEqual(filterCommands(commands, "tnemucod"), []);
  assert.deepEqual(filterCommands(commands, "board"), [commands[2]]);
});

const quickOpenItems: QuickOpenCandidate[] = [
  { kind: "file", name: "documents.tsx", path: "apps/web/src/documents.tsx" },
  { kind: "file", name: "app.tsx", path: "apps/web/src/app.tsx" },
  { kind: "file", name: "http-routes.ts", path: "packages/engine/src/http-routes.ts" },
  { kind: "file", name: "workspace-files.ts", path: "packages/engine/src/workspace-files.ts" },
];

test("quick open ranks an exact name match before path matches", () => {
  assert.deepEqual(
    filterQuickOpen(quickOpenItems, "app.tsx").map((i) => i.name),
    ["app.tsx", "documents.tsx"],
  );
});

test("quick open keeps nested note hits when only the full body matches", () => {
  const id = NoteId.from(24);
  const matches = [
    { id, in: NoteId.from(9), preview: " \n  Lab notes  \r\nDetails", childCount: 0 },
  ];
  assert.deepEqual(filterQuickOpen(quickOpenItems, "unseen paragraph", matches), [
    { kind: "note", id, name: "n-24 · Lab notes" },
  ]);
  assert.deepEqual(filterQuickOpen(quickOpenItems, "  ", matches), quickOpenItems);
});

test("Escape dispatches only to the topmost layer and cleans up removed layers", (t) => {
  const keydown = (key: string, options = {}) =>
    Object.assign(new Event("keydown", { cancelable: true }), { key, ...options });
  const target = new EventTarget();
  const add = t.mock.method(target, "addEventListener");
  const remove = t.mock.method(target, "removeEventListener");
  const push = createEscapeStack(target);
  const calls: string[] = [];
  const unmountDrawer = push(() => calls.push("drawer"));
  const unmountSelect = push(() => calls.push("select"));
  const unmountPicker = push(() => calls.push("picker"));
  assert.equal(add.mock.callCount(), 1);
  assert.equal(add.mock.calls[0]?.arguments[2], true);
  const event = keydown("Escape");
  assert.equal(target.dispatchEvent(event), false);
  assert.equal(event.cancelBubble, true);
  assert.deepEqual(calls, ["picker"]);
  unmountSelect();
  unmountPicker();
  target.dispatchEvent(keydown("Escape", { repeat: true }));
  target.dispatchEvent(keydown("Escape", { isComposing: true }));
  target.dispatchEvent(keydown("Enter"));
  target.dispatchEvent(keydown("Escape"));
  assert.deepEqual(calls, ["picker", "drawer"]);
  unmountDrawer();
  unmountDrawer();
  assert.equal(remove.mock.callCount(), 1);
  assert.equal(target.dispatchEvent(keydown("Escape")), true);
  assert.deepEqual(calls, ["picker", "drawer"]);
});
