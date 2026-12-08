import assert from "node:assert/strict";
import { test } from "node:test";
import { THINKING_LEVELS } from "@eevee/protocol";
import {
  dictionaries,
  LOCALE_STORAGE_KEY,
  readLocale,
  translate,
  writeLocale,
} from "./i18n-core.ts";
import { thinkingLevelLabel } from "./model-picker-core.ts";

test("resolves the locale using a valid preference or the browser language", () => {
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
    setItem: (key: string, value: string) => values.set(key, value),
    getItem: (key: string) => values.get(key) ?? null,
  };
  writeLocale(storage, "zh-CN");
  assert.equal(values.get(LOCALE_STORAGE_KEY), "zh-CN");
  assert.equal(readLocale(storage, "en"), "zh-CN");
  writeLocale(storage, "en");
  assert.equal(readLocale(storage, "zh"), "en");
});

test("both locales have the same keys and interpolation placeholders", () => {
  assert.deepEqual(Object.keys(dictionaries.en).sort(), Object.keys(dictionaries["zh-CN"]).sort());
  for (const key of Object.keys(dictionaries.en) as (keyof typeof dictionaries.en)[]) {
    assert.deepEqual(
      dictionaries.en[key].match(/\{\w+\}/g)?.sort(),
      dictionaries["zh-CN"][key].match(/\{\w+\}/g)?.sort(),
      key,
    );
  }
});

test("interpolates numbers and text without altering missing parameters", () => {
  assert.equal(
    translate("zh-CN", "{summary} (+{count} more)", { summary: "工作区", count: 0 }),
    "工作区（另有 0 项）",
  );
  assert.equal(translate("en", "Switch theme: {theme}"), "Switch theme: {theme}");
});

test("memory chapter status, context, and drill-down labels read naturally", () => {
  assert.equal(translate("zh-CN", "Memory synced"), "记忆已同步");
  assert.equal(translate("zh-CN", "Organizing"), "正在整理");
  assert.equal(translate("zh-CN", "Sync error"), "整理异常");
  assert.equal(translate("en", "{count} turn", { count: 1 }), "1 turn");
  assert.equal(translate("zh-CN", "{count} turns", { count: 18 }), "18 段对话");
  assert.equal(translate("zh-CN", "Earlier · {count} turns", { count: 4 }), "前半段 · 4 段");
  assert.equal(translate("en", "Later · {count} turns", { count: 4 }), "Later · 4 turns");
  assert.equal(translate("zh-CN", "Parent summary"), "上一层摘要");
  assert.equal(translate("zh-CN", "Original turns"), "原始对话");
  assert.equal(translate("zh-CN", "View context"), "查看上下文");
  assert.equal(translate("zh-CN", "Back to all memory"), "回到全部记忆");
});

test("localizes composer queue, slash commands, and rich Inbox controls", () => {
  const keys = [
    "Pending messages",
    "Withdraw and edit",
    "Slash commands",
    "Compact conversation",
    "Choose one or more options",
    "Preview",
  ] as const;
  assert.deepEqual(
    keys.map((key) => translate("en", key)),
    keys,
  );
  assert.deepEqual(
    keys.map((key) => translate("zh-CN", key)),
    ["待发送消息", "撤回并编辑", "斜杠命令", "压缩对话", "可选择一项或多项", "预览"],
  );
});

test("settings labels, provider copy, and MCP states read naturally in Chinese", () => {
  assert.deepEqual(
    (["General", "Providers", "Models", "Skills", "MCP", "Usage"] as const).map((key) =>
      translate("zh-CN", key),
    ),
    ["通用", "供应商", "模型", "技能", "MCP", "用量"],
  );
  assert.equal(translate("zh-CN", "Manage providers…"), "管理供应商…");
  assert.equal(translate("zh-CN", "Reasoning"), "推理");
  assert.equal(translate("zh-CN", "stdio"), "stdio");
  assert.equal(translate("zh-CN", "Import {count} models", { count: 3 }), "导入 3 个模型");
  assert.equal(translate("zh-CN", "New server"), "新建服务器");
  assert.equal(translate("zh-CN", "Authentication required"), "需要身份验证");
  assert.equal(translate("zh-CN", "Authenticate MCP server"), "验证 MCP 服务器身份");
  assert.equal(translate("zh-CN", "Tool exposure"), "工具可见性");
  assert.equal(translate("zh-CN", "Deferred"), "按需显示");
  assert.equal(translate("zh-CN", "Not set"), "未设置");
  assert.equal(translate("zh-CN", "Clear model"), "清除模型");
  assert.equal(translate("zh-CN", "Custom Profiles"), "自定义配置");
  assert.equal(translate("zh-CN", "Default Worker model"), "默认 Worker 模型");
});

test("thinking levels stay in English in both locales", () => {
  const labels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  assert.deepEqual(THINKING_LEVELS.map(thinkingLevelLabel), labels);
  for (const dictionary of Object.values(dictionaries)) {
    for (const level of labels) {
      assert.equal(Object.hasOwn(dictionary, level), false);
    }
  }
});

test("localizes document editing and preview controls", () => {
  const labels = [
    "Edit file",
    "Unsaved changes",
    "Reload from disk",
    "Overwrite",
    "Workbook sheets",
    "Fit image",
  ] as const;
  assert.deepEqual(
    labels.map((label) => translate("en", label)),
    labels,
  );
  assert.deepEqual(
    labels.map((label) => translate("zh-CN", label)),
    ["编辑文件", "有未保存的更改", "从磁盘重新加载", "覆盖", "工作表", "适应窗口"],
  );
});
