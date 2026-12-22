import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { readLocale, writeLocale } from "./i18n-core.ts";
import { projectEnvFromRows } from "./project-env.ts";
import { lastUsageDays } from "./settings-usage-core.ts";
import { resolveTheme, setChatWidth, setFontSize, setProseFont } from "./theme.ts";

test("default and invalid theme preferences follow the OS with Paper", () => {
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

test("reading preferences persist, apply immediately, and match the index.html boot script", (t) => {
  const dataset: DOMStringMap = {};
  const styles: Record<string, string> = {};
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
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
  const bootRoot = {
    lang: "",
    dataset: bootDataset,
    style: { setProperty: (key: string, value: string) => (bootStyles[key] = value) },
  };
  const bootContext = {
    document: { documentElement: bootRoot },
    localStorage,
    matchMedia: () => ({ matches: false }),
    navigator: { language: "zh-TW" },
  };
  for (const [proseFont, fontSize, chatWidth] of [
    ["sans", 14, "wide"],
    ["wenkai", 15, "standard"],
  ] as const) {
    const size = Math.min(20, Math.max(12, fontSize));
    setProseFont(proseFont);
    setFontSize(fontSize);
    setChatWidth(chatWidth);
    assert.equal(values.get("eevee-prose-font"), proseFont);
    assert.equal(values.get("eevee-font-size"), String(size));
    assert.equal(values.get("eevee-chat-width"), chatWidth);
    assert.equal(dataset.theme, "light");
    assert.equal(dataset.proseFont, proseFont);
    assert.equal(dataset.fontSize, String(size));
    assert.equal(dataset.chatWidth, chatWidth);
    assert.equal(styles["--ev-reading-size"], `${size / 16}rem`);
    assert.equal(styles["--ev-code-size"], `${(size - 1.5) / 16}rem`);
    runInNewContext(boot, bootContext);
    assert.equal(bootDataset.theme, "light");
    assert.equal(bootDataset.proseFont, proseFont);
    assert.equal(bootDataset.fontSize, String(size));
    assert.equal(bootDataset.chatWidth, chatWidth);
    assert.equal(bootStyles["--ev-reading-size"], styles["--ev-reading-size"]);
    assert.equal(bootStyles["--ev-code-size"], styles["--ev-code-size"]);
  }
  assert.equal(bootRoot.lang, readLocale(localStorage, "zh-TW"));
  writeLocale(localStorage, "en");
  runInNewContext(boot, bootContext);
  assert.equal(bootRoot.lang, "en");
  values.set("eevee-prose-font", "invalid");
  values.set("eevee-font-size", "invalid");
  values.set("eevee-chat-width", "invalid");
  values.set("eevee-theme-preset", "invalid");
  runInNewContext(boot, bootContext);
  assert.equal(bootDataset.themePreset, "paper");
  assert.equal(bootDataset.proseFont, "wenkai");
  assert.equal(bootDataset.fontSize, "15");
  assert.equal(bootDataset.chatWidth, "standard");
  assert.equal(bootStyles["--ev-reading-size"], "0.9375rem");
  assert.equal(bootStyles["--ev-code-size"], "0.84375rem");
});

test("projectEnvFromRows reports the first invalid env row", () => {
  assert.deepEqual(projectEnvFromRows([{ id: 4, name: "", value: "orphan" }]), {
    issue: { rowId: 4, message: "Variable {count} needs a name.", params: { count: 1 } },
  });
  assert.deepEqual(projectEnvFromRows([{ id: 1, name: "1BAD", value: "x" }]), {
    issue: { rowId: 1, message: "Invalid variable name: {name}", params: { name: "1BAD" } },
  });
});

test("usage chart includes exactly 14 UTC days, filling gaps and ignoring old buckets", () => {
  const bucket = {
    input: 80,
    output: 40,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 120,
    cost: 0.15,
    turns: 1,
  };
  const days = lastUsageDays(
    [
      { ...bucket, date: "2026-05-20" },
      { ...bucket, date: "2026-06-01" },
      { ...bucket, date: "2026-06-03" },
    ],
    new Date("2026-06-03T00:30:00Z"),
  );
  assert.equal(days.length, 14);
  assert.deepEqual(days[0], { date: "2026-05-21", tokens: 0, cost: 0 });
  assert.deepEqual(days.slice(-3), [
    { date: "2026-06-01", tokens: 120, cost: 0.15 },
    { date: "2026-06-02", tokens: 0, cost: 0 },
    { date: "2026-06-03", tokens: 120, cost: 0.15 },
  ]);
});
