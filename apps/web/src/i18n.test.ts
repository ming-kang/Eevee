import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LOCALE_STORAGE_KEY,
  type LocaleKey,
  readLocale,
  translate,
  writeLocale,
  zhCN,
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

test("Chinese labels name what the person can do in each context", () => {
  const zh = (key: LocaleKey) => translate("zh-CN", key);
  assert.equal(zh("My messages"), "我的消息");
  assert.equal(zh("Needs attention"), "待回复");
  assert.equal(zh("Configuration issues"), "配置问题");
  assert.equal(zh("Your own answer"), "其他答案");
  assert.equal(zh("Other…"), "其他…");
  assert.equal(zh("Compare your edits"), "对比修改");
  assert.equal(zh("Background task cancelled"), "后台任务已取消");
});

test("English messages agree with a count of one", () => {
  const plural = /(?<!Variable )\b1 (?:(?:more|new|pending|queued|tool) )?(?!ms\b)\w+s\b/;
  const wrong = (Object.keys(zhCN) as LocaleKey[]).filter(
    (key) =>
      key.includes("{count}") &&
      plural.test(translate("en", key, { count: 1 })) &&
      !Object.keys(zhCN).some((other) => /\b1\b/.test(other) && sameNoun(other, key)),
  );
  assert.deepEqual(wrong, []);
  assert.equal(translate("en", "{count} annotations", { count: 2 }), "2 annotations");
});

function sameNoun(single: string, many: string) {
  return `${single.replace("1", "{count}")}s` === many;
}

test("translations preserve placeholders and leave missing params intact", () => {
  for (const key of Object.keys(zhCN) as LocaleKey[]) {
    assert.deepEqual(
      translate("en", key)
        .match(/\{\w+\}/g)
        ?.sort(),
      translate("zh-CN", key)
        .match(/\{\w+\}/g)
        ?.sort(),
      key,
    );
  }
  assert.equal(translate("en", "{count} tools", { count: 5 }), "5 tools");
  assert.equal(translate("en", "Can’t find {path}."), "Can’t find {path}.");
  assert.equal(
    translate("zh-CN", "{count} tools", { count: 5 }),
    zhCN["{count} tools"].replace("{count}", "5"),
  );
});
