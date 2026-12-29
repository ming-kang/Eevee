import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ariaShortcut,
  matchesShortcut,
  runShortcut,
  SHORTCUT_SHEET,
  SHORTCUTS,
  type ShortcutName,
  shortcutHint,
  shortcutKeys,
  shortcutLabel,
} from "./shortcuts.ts";

const names = Object.keys(SHORTCUTS) as ShortcutName[];

function press(key: string, code: string, ...held: ("alt" | "ctrl" | "meta" | "shift")[]) {
  return {
    key,
    code,
    altKey: held.includes("alt"),
    ctrlKey: held.includes("ctrl"),
    metaKey: held.includes("meta"),
    shiftKey: held.includes("shift"),
  };
}

const matched = (event: ReturnType<typeof press>) =>
  names.filter((name) => matchesShortcut(event, name));

test("the shortcut sheet lists every shortcut once", () => {
  const listed = SHORTCUT_SHEET.flatMap(({ rows }) => rows.map(([shortcut]) => shortcut)).filter(
    (shortcut) => typeof shortcut === "string",
  );
  assert.deepEqual(listed.toSorted(), names.toSorted());
});

test("no two shortcuts share keys", () => {
  const all = names.flatMap((name): string[] => [...SHORTCUTS[name]]);
  assert.equal(new Set(all).size, all.length);
});

test("modifiers tell neighbouring shortcuts apart", () => {
  assert.deepEqual(matched(press("b", "KeyB", "ctrl")), ["sidebar"]);
  assert.deepEqual(matched(press("B", "KeyB", "ctrl", "shift")), ["board"]);
  assert.deepEqual(matched(press("∫", "KeyB", "meta", "alt")), ["chat"]);
  assert.deepEqual(matched(press("k", "KeyK", "ctrl")), ["palette"]);
  assert.deepEqual(matched(press("p", "KeyP", "ctrl")), ["quickOpen"]);
  assert.deepEqual(matched(press("p", "KeyP", "meta")), ["quickOpen"]);
  assert.deepEqual(matched(press("P", "KeyP", "ctrl", "shift")), ["palette"]);
  assert.deepEqual(matched(press("<", "Comma", "ctrl", "shift")), ["projectSettings"]);
  assert.deepEqual(matched(press("?", "Slash", "shift")), ["shortcuts"]);
  assert.deepEqual(matched(press("b", "KeyB")), []);
  assert.deepEqual(matched(press("Backspace", "Backspace", "ctrl", "shift")), ["stop"]);
  assert.deepEqual(matched(press("Enter", "Enter", "alt")), []);
});

test("shortcuts follow the letter typed, and the key position when no Latin letter is", () => {
  assert.deepEqual(matched(press("з", "KeyP", "ctrl")), ["quickOpen"]);
  assert.deepEqual(matched(press("l", "KeyP", "ctrl")), [], "Dvorak types L on the P key");
  assert.deepEqual(matched(press("p", "KeyR", "ctrl")), ["quickOpen"], "Dvorak P");
  assert.deepEqual(matched(press("¡", "Digit1", "alt")), ["router"]);
  assert.deepEqual(matched(press("1", "Numpad1", "alt")), [], "Windows character code entry");
});

test("labels and hints spell the same keys for the platform", () => {
  assert.equal(shortcutKeys("palette", false), "Ctrl+Shift+P / Ctrl+K");
  assert.equal(shortcutKeys("moveTicket", true), "⌥↑ / ⌥↓");
  assert.equal(shortcutLabel("Mod+Alt+B", true), "⌘⌥B");
  assert.match(shortcutHint("Find", "find"), /^Find · /);
  assert.equal(ariaShortcut("board", false), "Alt+2 Control+Shift+B");
});

test("pressing any unrelated key never throws when extra actions are passed", () => {
  const actions = {
    history: () => {},
    fullRecord: () => {},
  } as unknown as Parameters<typeof runShortcut>[1];
  assert.doesNotThrow(() =>
    runShortcut(
      Object.assign(new Event("keydown"), {
        key: "Escape",
        code: "Escape",
        repeat: false,
        isComposing: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
      }) as unknown as KeyboardEvent,
      actions,
    ),
  );
});
