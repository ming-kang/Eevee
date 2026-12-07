import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveTheme, THEME_PRESETS } from "./theme.ts";

test("default and invalid preferences follow the OS with Paper", () => {
  assert.deepEqual(resolveTheme(undefined, false), {
    preference: "system",
    preset: "paper",
    scheme: "light",
  });
  assert.deepEqual(resolveTheme({ getItem: () => "invalid" }, true), {
    preference: "system",
    preset: "paper",
    scheme: "dark",
  });
});

test("all presets persist independently of the preferred scheme", () => {
  for (const { id, swatches } of THEME_PRESETS) {
    assert.equal(swatches.light.length, 5);
    assert.equal(swatches.dark.length, 5);
    for (const scheme of ["light", "dark"] as const) {
      const theme = resolveTheme(
        { getItem: (key) => (key === "eevee-theme" ? scheme : id) },
        scheme === "light",
      );
      assert.deepEqual(theme, { preference: scheme, preset: id, scheme });
    }
  }
});
