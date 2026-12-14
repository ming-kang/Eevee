import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dictionaries,
  LOCALE_STORAGE_KEY,
  readLocale,
  translate,
  writeLocale,
} from "./i18n-core.ts";

test("resolves locale from a valid preference or the browser language, tolerating blocked storage", () => {
  assert.equal(readLocale(undefined, "ZH-Hant-TW"), "zh-CN");
  assert.equal(readLocale(undefined, "en-GB"), "en");
  assert.equal(readLocale({ getItem: () => "fr" }, "zh-SG"), "zh-CN");
  assert.equal(readLocale({ getItem: () => "en" }, "zh-CN"), "en");
  assert.equal(
    readLocale(
      {
        getItem: () => {
          throw new Error("blocked");
        },
      },
      "fr",
    ),
    "en",
  );
});

test("persists and restores the chosen language", () => {
  const values = new Map<string, string>();
  const storage = {
    setItem: (key: string, value: string) => void values.set(key, value),
    getItem: (key: string) => values.get(key) ?? null,
  };
  writeLocale(storage, "zh-CN");
  assert.equal(values.get(LOCALE_STORAGE_KEY), "zh-CN");
  assert.equal(readLocale(storage, "en"), "zh-CN");
  writeLocale(storage, "en");
  assert.equal(readLocale(storage, "zh"), "en");
});

test("both locales share keys and interpolation placeholders; interpolation leaves missing params", () => {
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries["zh-CN"]).sort());
  for (const key of Object.keys(dictionaries.en) as (keyof typeof dictionaries.en)[]) {
    assert.deepEqual(
      dictionaries.en[key].match(/\{\w+\}/g)?.sort(),
      dictionaries["zh-CN"][key].match(/\{\w+\}/g)?.sort(),
      key,
    );
  }
  assert.equal(translate("en", "{count} tools", { count: 5 }), "5 tools");
  assert.equal(translate("en", "Switch theme: {theme}"), "Switch theme: {theme}");
  assert.equal(translate("zh-CN", "Dreamer"), "Dreamer");
});
