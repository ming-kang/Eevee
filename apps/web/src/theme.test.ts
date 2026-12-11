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
  const styles: Record<string, string> = {};
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
  const document = {
    documentElement: {
      dataset,
      style: { setProperty: (key: string, value: string) => (styles[key] = value) },
    },
  };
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
  const bootStyles: Record<string, string> = {};
  const bootContext = {
    document: {
      documentElement: {
        dataset: bootDataset,
        style: { setProperty: (key: string, value: string) => (bootStyles[key] = value) },
      },
    },
    localStorage,
    matchMedia: () => ({ matches: false }),
  };
  for (const [proseFont, fontSize, chatWidth] of [
    ["sans", 14, "wide"],
    ["mono", 18, "wide"],
    ["wenkai", 25, "standard"],
    ["wenkai", 15, "standard"],
  ] as const) {
    const size = Math.min(20, Math.max(12, fontSize));
    setProseFont(proseFont);
    setFontSize(fontSize);
    setChatWidth(chatWidth);
    assert.equal(values.get("eevee-prose-font"), proseFont);
    assert.equal(values.get("eevee-font-size"), String(size));
    assert.equal(values.get("eevee-chat-width"), chatWidth);
    assert.equal(dataset.proseFont, proseFont);
    assert.equal(dataset.fontSize, String(size));
    assert.equal(dataset.chatWidth, chatWidth);
    assert.equal(styles["--ev-ui-size"], `${size}px`);
    assert.equal(styles["--ev-code-size"], `${size - 1.5}px`);
    runInNewContext(boot, bootContext);
    assert.equal(bootDataset.proseFont, proseFont);
    assert.equal(bootDataset.fontSize, String(size));
    assert.equal(bootDataset.chatWidth, chatWidth);
    assert.equal(bootStyles["--ev-ui-size"], `${size}px`);
    assert.equal(bootStyles["--ev-code-size"], `${size - 1.5}px`);
  }
  values.set("eevee-prose-font", "invalid");
  values.set("eevee-font-size", "invalid");
  values.set("eevee-chat-width", "invalid");
  values.set("eevee-theme-preset", "invalid");
  runInNewContext(boot, bootContext);
  assert.equal(bootDataset.themePreset, "paper");
  assert.equal(bootDataset.proseFont, "wenkai");
  assert.equal(bootDataset.fontSize, "15");
  assert.equal(bootDataset.chatWidth, "standard");
  assert.equal(bootStyles["--ev-ui-size"], "15px");
  assert.equal(bootStyles["--ev-code-size"], "13.5px");
});
