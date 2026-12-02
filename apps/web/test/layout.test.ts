import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clampSide,
  computeNavMinWidth,
  isRailDrawerViewport,
  isSideDrawerViewport,
  MAIN_MIN_WIDTH,
  NAV_HEADER_CHROME_PX,
  NAV_MAX,
  NAV_MIN,
  RAIL_DRAWER_BP,
  resolveEffectivePanelWidths,
  SIDE_DRAWER_BP,
} from "../src/lib/layout.ts";

test("drawer viewport breakpoints match shell container queries", () => {
  assert.equal(isSideDrawerViewport(SIDE_DRAWER_BP), true);
  assert.equal(isSideDrawerViewport(SIDE_DRAWER_BP + 1), false);
  assert.equal(isRailDrawerViewport(RAIL_DRAWER_BP), true);
  assert.equal(isRailDrawerViewport(RAIL_DRAWER_BP + 1), false);
});

test("resolveEffectivePanelWidths preserves minimum main width when both panels are docked", () => {
  const viewportWidth = 1240;
  const resolved = resolveEffectivePanelWidths({
    sideWidth: 380,
    railWidth: 560,
    sideCollapsed: false,
    railCollapsed: false,
    withRail: true,
    viewportWidth,
  });
  assert.ok(
    viewportWidth - resolved.effectiveSideWidth - resolved.effectiveRailWidth >= MAIN_MIN_WIDTH,
  );
  assert.ok(resolved.effectiveSideWidth >= 210);
  assert.ok(resolved.effectiveRailWidth >= 300);
});

test("resolveEffectivePanelWidths restores full preferred widths on wide viewports", () => {
  const resolved = resolveEffectivePanelWidths({
    sideWidth: 320,
    railWidth: 460,
    sideCollapsed: false,
    railCollapsed: false,
    withRail: true,
    viewportWidth: 1920,
  });
  assert.equal(resolved.effectiveSideWidth, 320);
  assert.equal(resolved.effectiveRailWidth, 460);
});

test("computeNavMinWidth expands minimum sidebar width to fit active project title within viewport cap", () => {
  assert.equal(computeNavMinWidth(undefined, 1440), NAV_MIN);
  assert.equal(computeNavMinWidth(40, 1440), NAV_MIN);
  assert.equal(computeNavMinWidth(160, 1440), 160 + NAV_HEADER_CHROME_PX);
  assert.equal(computeNavMinWidth(500, 1440), NAV_MAX);
  assert.equal(computeNavMinWidth(500, 900), Math.floor(900 * 0.34));

  const titleMin = computeNavMinWidth(170, 1440);
  assert.equal(clampSide(220, 1440, titleMin), titleMin);

  const resolved = resolveEffectivePanelWidths({
    sideWidth: 252,
    railWidth: 380,
    sideCollapsed: false,
    railCollapsed: true,
    withRail: false,
    viewportWidth: 1440,
    minSideWidth: titleMin,
  });
  assert.equal(resolved.effectiveSideMin, titleMin);
  assert.equal(resolved.effectiveSideWidth, titleMin);
});
