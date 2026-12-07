import assert from "node:assert/strict";
import { test } from "node:test";
import { filterCommands } from "./command-palette.ts";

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
