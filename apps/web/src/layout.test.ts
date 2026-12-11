import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clampWidth,
  collapsesOnDrag,
  computeNavMinWidth,
  isBeyondSashDeadZone,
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

test("effective widths preserve the measured title and inspector defaults when room permits", () => {
  const { nav, inspector } = resolveEffectivePanelWidths(base);
  assert.equal(nav, 318);
  assert.equal(inspector, 380);
});

test("effective widths trim the inspector first and reserve exactly 440px for center", () => {
  const preferences = { ...base, viewportWidth: 1201, navWidth: 400, inspectorWidth: 640 };
  const { nav, inspector, inspectorMax } = resolveEffectivePanelWidths(preferences);
  assert.equal(nav, 400);
  assert.equal(inspector, 361);
  assert.equal(inspectorMax, 361);
  assert.equal(preferences.viewportWidth - nav - inspector, 440);
  assert.equal(resolveEffectivePanelWidths({ ...preferences, viewportWidth: 1600 }).inspector, 640);
});

test("collapsing one pane frees space for the other without changing its preference", () => {
  const prefs = { ...base, viewportWidth: 1201, navWidth: 400, inspectorWidth: 640 };
  const leftClosed = resolveEffectivePanelWidths({ ...prefs, navCollapsed: true });
  assert.equal(leftClosed.nav, 0);
  assert.equal(leftClosed.inspector, 640);
  const rightClosed = resolveEffectivePanelWidths({ ...prefs, inspectorCollapsed: true });
  assert.equal(rightClosed.nav, 400);
  assert.equal(rightClosed.inspector, 0);
});

test("overlay and mobile panes do not claim docked width", () => {
  for (const viewportWidth of [881, 1100, 1200]) {
    const { nav, inspector } = resolveEffectivePanelWidths({ ...base, viewportWidth });
    assert.equal(inspector, 0);
    assert.ok(nav > 0);
    assert.ok(viewportWidth - nav >= 440);
  }
  const { nav, inspector } = resolveEffectivePanelWidths({ ...base, viewportWidth: 880 });
  assert.equal(nav, 0);
  assert.equal(inspector, 0);
});

test("widths round and clamp, while malformed preferences use defaults", () => {
  assert.equal(clampWidth(152, 212, 400), 212);
  assert.equal(clampWidth(271.7, 212, 400), 272);
  assert.equal(clampWidth(812, 212, 400), 400);
  for (const value of [null, "", "  ", "bad", "Infinity", "-42", "0"]) {
    assert.equal(parseStoredWidth(value, 380, 300, 640), 380);
  }
  assert.equal(parseStoredWidth("280", 380, 300, 640), 300);
  assert.equal(parseStoredWidth("900", 380, 300, 640), 640);
  assert.equal(parseStoredWidth("406.5", 380, 300, 640), 407);
  assert.equal(parseStoredCollapsed("1"), true);
  for (const value of [null, "", "0", "true"]) assert.equal(parseStoredCollapsed(value), false);
});

test("dragging a sash past its over-drag allowance collapses the pane", () => {
  assert.equal(collapsesOnDrag("left", 149), true);
  assert.equal(collapsesOnDrag("left", 150), false);
  assert.equal(collapsesOnDrag("right", 237), true);
  assert.equal(collapsesOnDrag("right", 238), false);
});

test("a sash drag starts only after 4px of travel", () => {
  assert.equal(isBeyondSashDeadZone(100, 103), false);
  assert.equal(isBeyondSashDeadZone(100, 97), false);
  assert.equal(isBeyondSashDeadZone(100, 104), true);
  assert.equal(isBeyondSashDeadZone(100, 96), true);
});
