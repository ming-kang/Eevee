import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompatFieldInfo } from "@eevee/protocol";
import {
  buildCompatPayload,
  compatDraftError,
  compatDraftFrom,
  compatDraftKeys,
  compatFieldText,
  removeCompatKey,
  setCompatText,
  setCompatValue,
} from "./compat-draft.ts";

const FIELDS: CompatFieldInfo[] = [
  { key: "supportsStrictMode", kind: "boolean" },
  { key: "thinkingFormat", kind: "enum", options: ["openrouter", "zai"] },
  { key: "maxTokensField", kind: "number" },
  { key: "openRouterRouting", kind: "json" },
  { key: "paramMap", kind: "stringMap" },
];

test("draft starts from stored values and preserves keys", () => {
  const draft = compatDraftFrom({ thinkingFormat: "openrouter", extra: { a: 1 } });
  assert.deepEqual(compatDraftKeys(draft), ["thinkingFormat", "extra"]);
  assert.deepEqual(buildCompatPayload(draft, FIELDS), {
    thinkingFormat: "openrouter",
    extra: { a: 1 },
  });
});

test("setCompatValue sets and removes values, clearing pending text", () => {
  let draft = compatDraftFrom();
  draft = setCompatText(draft, "thinkingFormat", "pending");
  assert.deepEqual(compatDraftKeys(draft), ["thinkingFormat"]);
  draft = setCompatValue(draft, "thinkingFormat", "zai");
  assert.deepEqual(draft.pending, {});
  assert.deepEqual(buildCompatPayload(draft, FIELDS), { thinkingFormat: "zai" });
  draft = removeCompatKey(draft, "thinkingFormat");
  assert.deepEqual(buildCompatPayload(draft, FIELDS), {});
});

test("pending text wins over stored values and parses per field kind", () => {
  let draft = compatDraftFrom({ supportsStrictMode: true, maxTokensField: 5 });
  draft = setCompatText(draft, "supportsStrictMode", '{"x":1}');
  draft = setCompatText(draft, "maxTokensField", "12.5");
  assert.deepEqual(buildCompatPayload(draft, FIELDS), {
    supportsStrictMode: { x: 1 },
    maxTokensField: 12.5,
  });
  draft = setCompatText(draft, "openRouterRouting", '{"only":["a"]}');
  assert.deepEqual(buildCompatPayload(draft, FIELDS).openRouterRouting, { only: ["a"] });
});

test("blank pending text drops the key", () => {
  const draft = setCompatText(compatDraftFrom(), "thinkingFormat", "   ");
  assert.deepEqual(buildCompatPayload(draft, FIELDS), {});
});

test("invalid pending values throw labeled errors", () => {
  let draft = setCompatText(compatDraftFrom(), "maxTokensField", "abc");
  assert.throws(() => buildCompatPayload(draft, FIELDS), /valid number/);
  draft = setCompatText(compatDraftFrom(), "thinkingFormat", "{oops");
  assert.throws(() => buildCompatPayload(draft, FIELDS), /valid JSON/);
});

test("unknown keys fall back to JSON parsing", () => {
  const draft = setCompatText(compatDraftFrom(), "customFlag", '"enabled"');
  assert.deepEqual(buildCompatPayload(draft, FIELDS), { customFlag: "enabled" });
});

test("compatDraftError reports the first invalid pending value", () => {
  let draft = compatDraftFrom();
  assert.equal(compatDraftError(draft, FIELDS), undefined);
  draft = setCompatText(draft, "maxTokensField", "not a number");
  assert.match(compatDraftError(draft, FIELDS) ?? "", /valid number/);
  draft = setCompatText(draft, "maxTokensField", "42");
  assert.equal(compatDraftError(draft, FIELDS), undefined);
});

test("stringMap fields parse key=value lines", () => {
  const draft = setCompatText(compatDraftFrom(), "paramMap", " a = 1 \nb=2\n");
  assert.deepEqual(buildCompatPayload(draft, FIELDS), { paramMap: { a: "1", b: "2" } });
  const bad = setCompatText(compatDraftFrom(), "paramMap", "no-separator");
  assert.throws(() => buildCompatPayload(bad, FIELDS), /key=value lines/);
  assert.deepEqual(compatFieldText("stringMap", { a: "1", b: "2" }), "a=1\nb=2");
});
