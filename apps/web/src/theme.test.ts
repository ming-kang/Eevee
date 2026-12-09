import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { resolveTheme, setChatWidth, setFontSize, setProseFont, THEME_PRESETS } from "./theme.ts";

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

test("reading preferences persist and apply to the root immediately and at startup", (t) => {
  const dataset: DOMStringMap = {};
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  const document = { documentElement: { dataset } };
  for (const [key, value] of Object.entries({ document, window: { localStorage } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const boot = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(boot);
  const bootDataset: DOMStringMap = {};
  const bootContext = {
    document: { documentElement: { dataset: bootDataset } },
    localStorage,
    matchMedia: () => ({ matches: false }),
  };
  for (const [proseFont, fontSize, chatWidth] of [
    ["sans", "small", "wide"],
    ["mono", "large", "wide"],
    ["wenkai", "xlarge", "standard"],
    ["wenkai", "standard", "standard"],
  ] as const) {
    setProseFont(proseFont);
    setFontSize(fontSize);
    setChatWidth(chatWidth);
    assert.equal(values.get("eevee-prose-font"), proseFont);
    assert.equal(values.get("eevee-font-size"), fontSize);
    assert.equal(values.get("eevee-chat-width"), chatWidth);
    assert.equal(dataset.proseFont, proseFont);
    assert.equal(dataset.fontSize, fontSize);
    assert.equal(dataset.chatWidth, chatWidth);
    runInNewContext(boot, bootContext);
    assert.equal(bootDataset.proseFont, proseFont);
    assert.equal(bootDataset.fontSize, fontSize);
    assert.equal(bootDataset.chatWidth, chatWidth);
  }
  values.set("eevee-prose-font", "invalid");
  values.set("eevee-font-size", "invalid");
  values.set("eevee-chat-width", "invalid");
  runInNewContext(boot, bootContext);
  assert.equal(bootDataset.proseFont, "wenkai");
  assert.equal(bootDataset.fontSize, "standard");
  assert.equal(bootDataset.chatWidth, "standard");
});
