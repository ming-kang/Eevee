import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_ROUTER_CONTEXT_TOKENS, DEFAULT_WORKER_CONTEXT_TOKENS } from "@eevee/protocol";
import { translate } from "./i18n-core.ts";
import { contextLimitSetting } from "./settings-general-core.ts";

test("each context limit names the role and unit for the setting it edits", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    for (const [role, field, fallback] of [
      ["Router", "routerContextTokens", DEFAULT_ROUTER_CONTEXT_TOKENS],
      ["Worker", "workerContextTokens", DEFAULT_WORKER_CONTEXT_TOKENS],
    ] as const) {
      const setting = contextLimitSetting(role, (key, params) => translate(locale, key, params));
      assert.equal(setting.field, field);
      assert.equal(setting.fallback, fallback);
      assert.ok(setting.label.includes(role));
      assert.match(setting.label, /token/);
      assert.ok(setting.label.includes(locale === "en" ? "context" : "上下文"));
    }
  }
});
