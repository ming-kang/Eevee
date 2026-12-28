import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pickerHorizontalPosition } from "./picker-popover.ts";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

test("content-sized popovers align to the measured width and stay inside the viewport", () => {
  const rect = { left: 300, width: 28 };
  assert.deepEqual(pickerHorizontalPosition("content", rect, 132, 1280, 180, "end"), {
    left: 300 + 28 - 132,
    width: 132,
  });
  assert.deepEqual(pickerHorizontalPosition("content", rect, 120, 1280, 180, "start"), {
    left: 300,
    width: 120,
  });
  assert.deepEqual(
    pickerHorizontalPosition("content", { left: 4, width: 28 }, 120, 1280, 180, "end"),
    {
      left: 8,
      width: 120,
    },
  );
  assert.deepEqual(
    pickerHorizontalPosition("content", { left: 1180, width: 28 }, 180, 1280, 180, "start"),
    {
      left: 1280 - 180 - 8,
      width: 180,
    },
  );
  assert.deepEqual(
    pickerHorizontalPosition("content", { left: 4, width: 28 }, 900, 480, 180, "start"),
    { left: 8, width: 464 },
  );
});

test("non-menu numeric and trigger widths keep their existing placement", () => {
  const rect = { left: 500, width: 120 };
  assert.deepEqual(pickerHorizontalPosition(276, rect, 0, 1280, 180, "start"), {
    left: 500,
    width: 276,
  });
  assert.deepEqual(pickerHorizontalPosition("trigger", rect, 0, 1280, 180, "start"), {
    left: 500,
    width: 180,
  });
  assert.deepEqual(
    pickerHorizontalPosition(160, { left: 600, width: 40 }, 0, 1280, 120, "center"),
    {
      left: 540,
      width: 160,
    },
  );
});

test("action menus size to content with bounds instead of fixed pixel widths", () => {
  const menu = read("action-menu.tsx");
  const hook = read("picker-popover.ts");
  const css = read("styles/pickers.css");
  const tabs = read("center-tabs.tsx");
  const composer = read("message-composer.tsx");
  const modelPicker = read("model-picker.tsx");

  assert.match(menu, /usePickerPopover<\s*HTMLDivElement,\s*Anchor\s*>\("down", "content"/);
  assert.doesNotMatch(menu, /width\s*=\s*208|width\?:\s*number|224, "start"/);
  assert.match(hook, /preferredWidth:\s*number\s*\|\s*"trigger"\s*\|\s*"content"/);
  assert.match(hook, /panel\.getBoundingClientRect\(\)\.width/);
  assert.match(hook, /new ResizeObserver\(/);

  const actionRule = css.slice(css.indexOf(".action-menu {"), css.indexOf(".action-menu {") + 400);
  assert.match(actionRule, /max-content/);
  assert.match(actionRule, /min-width:\s*7\.5rem/);
  assert.match(actionRule, /max-width:\s*min\(22rem,/);

  const tabsMenu = tabs.slice(
    tabs.indexOf("<ActionMenu"),
    tabs.indexOf("groups={", tabs.indexOf("<ActionMenu")),
  );
  assert.doesNotMatch(tabsMenu, /width=\{/);
  const addMenu = composer.slice(
    composer.indexOf("<ActionMenu"),
    composer.indexOf("groups={", composer.indexOf("<ActionMenu")),
  );
  assert.doesNotMatch(addMenu, /width=\{/);

  assert.match(modelPicker, /usePickerPopover\("down", 276\)/);
});
