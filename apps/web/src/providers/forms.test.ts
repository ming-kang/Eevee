import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BuiltinModelCandidate,
  type CompatFieldInfo,
  type ModelDetail,
  type ProviderDetail,
  REDACTED_SECRET,
} from "@eevee/protocol";
import {
  connectionDraft,
  connectionPatch,
  createRequest,
  customValues,
  importEntries,
  probeRequest,
  selectModels,
} from "./connection.ts";
import { checkUrl, compatValues, headerRows, headerValues, safeProblem } from "./fields.ts";
import { labels } from "./messages.ts";
import { applyCandidate, inheritedCompat, modelDraft, modelPatch, thinkingRules } from "./model.ts";
import { presetForUrl } from "./presets.ts";

const t = labels.en;
const api = "openai-completions";
const baseUrl = "https://api.example.test/v1";
const provider: ProviderDetail = {
  id: "example",
  name: "Example",
  api,
  baseUrl,
  authMethods: { apiKey: true, apiKeyLogin: false, oauth: false },
  configured: true,
  kind: "custom",
  models: [],
  modelCount: 0,
  config: {
    baseUrl,
    api,
    authHeader: true,
    headers: { "X-Api-Key": REDACTED_SECRET },
    compat: { store: false },
  },
};
const model: ModelDetail = {
  provider: provider.id,
  id: "m",
  name: "Model",
  api,
  baseUrl,
  reasoning: true,
  input: ["text"],
  contextWindow: 64_000,
  maxTokens: 4_096,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  available: true,
  isCustom: false,
  isBuiltin: true,
  hasOverride: false,
  supportedThinkingLevels: ["high"],
  thinkingLevels: thinkingRules(),
};

test("credentials go to the credential store, not the provider configuration or catalog import", () => {
  const draft = { ...connectionDraft(), baseUrl, api, key: " credential " };
  assert.equal(probeRequest(draft, t).apiKey, "credential");
  const taken = new Set(["example"]);
  const suggested = customValues(draft, [api], taken);
  const input = createRequest(suggested, taken, [], t);
  assert.equal(input.id, "example-custom");
  assert.equal(Object.hasOwn(input, "apiKey"), false);
  assert.deepEqual(input.credential, { key: "credential" });
  assert.throws(
    () => createRequest({ ...suggested, id: "example" }, taken, [], t),
    /already in use/,
  );
  assert.throws(() => createRequest({ ...suggested, id: ".." }, taken, [], t), /valid ID/);
});

test("known hosts suggest only supported APIs and unused IDs", () => {
  const taken = new Set(["openai", "openai-custom"]);
  assert.deepEqual(presetForUrl("https://api.openai.com", [api], taken), {
    api,
    name: "OpenAI",
    id: "openai-custom-2",
  });
  assert.equal(presetForUrl("https://api.anthropic.com", [api], taken).api, "");
  assert.equal(presetForUrl("http://127.0.0.1:1234", [], taken).id, "127-0-0-1");
});

test("URL validation rejects credentials, query, fragment, non-HTTP and missing custom URLs", () => {
  for (const value of [
    "",
    "https://name@host.test",
    "https://host.test/?token=x",
    "https://host.test/#x",
    "file:///example",
  ])
    assert.throws(() => checkUrl(value, true, t), /HTTPS/);
  assert.equal(checkUrl("", false, t), "");
  assert.equal(checkUrl(` ${baseUrl} `, true, t), baseUrl);
});

test("provider patches omit unchanged fields and use null to remove overrides", () => {
  const draft = connectionDraft(provider.config);
  assert.deepEqual(connectionPatch(draft, provider, [], t), {});
  assert.deepEqual(
    connectionPatch(
      { ...draft, name: " Test ", headers: [], authHeader: undefined, compat: {} },
      provider,
      [],
      t,
    ),
    { name: "Test", headers: null, authHeader: null, compat: null },
  );
  assert.throws(() => connectionPatch({ ...draft, api: "" }, provider, [], t), /API type/);
});

test("redacted headers survive a case change, but cannot be moved to a new key", () => {
  const previous = { Authorization: REDACTED_SECRET };
  const rows = headerRows({ authorization: REDACTED_SECRET });
  assert.deepEqual(headerValues(rows, previous, t), { authorization: REDACTED_SECRET });
  assert.throws(() => headerValues(rows, {}, t), /real value/);
  assert.throws(
    () => headerValues([...rows, { id: 1, name: "Authorization", value: "other" }], previous, t),
    /Duplicate/,
  );
  assert.throws(() => headerValues(headerRows({ X: "a\nb" }), {}, t), /Invalid/);
});

test("errors preserve the reason, not a submitted credential or URL", () => {
  const detail = safeProblem(
    { message: "Rejected", detail: `Unknown service at ${baseUrl} with example-secret` },
    ["example-secret"],
  );
  assert.equal(detail, "Rejected: Unknown service at [URL] with [REDACTED]");
});

test("selecting filtered results retains other choices and cannot import existing entries", () => {
  const models = [
    { id: "old", exists: true },
    { id: "first", exists: false },
    { id: "next", exists: false, reasoning: true },
  ];
  const initial = new Set(["first"]);
  const next = selectModels(models, initial, true);
  assert.deepEqual([...initial], ["first"]);
  assert.deepEqual([...next], ["first", "next"]);
  const filtered = selectModels(models.slice(0, 2), next, false);
  assert.deepEqual(importEntries(models, filtered, api), [{ id: "next", reasoning: true, api }]);
  assert.deepEqual(importEntries(models, new Set(["old", "missing"])), []);
});

test("typed compatibility accepts booleans, enums, numbers, map lines and arbitrary JSON without rewriting unknown settings", () => {
  const fields: CompatFieldInfo[] = [
    { key: "store", kind: "boolean" },
    { key: "type", kind: "enum", options: ["a"] },
    { key: "size", kind: "number" },
    { key: "map", kind: "stringMap" },
  ];
  const draft = {
    store: { text: "false" },
    type: { text: "a" },
    size: { text: "1.5" },
    map: { text: "a = x\nb=2" },
    json: { text: "[1]" },
    extra: { value: { unknown: 1 } },
  };
  assert.deepEqual(compatValues(draft, fields, t), {
    store: false,
    type: "a",
    size: 1.5,
    map: { a: "x", b: "2" },
    json: [1],
    extra: { unknown: 1 },
  });
  assert.throws(() => compatValues({ map: { text: "bad" } }, fields, t), /key=value/);
  assert.throws(() => compatValues({ size: { text: "NaN" } }, fields, t), /number/);
  assert.throws(() => compatValues({ json: { text: "oops" } }, fields, t), /JSON/);
});

test("custom entries retain provider inheritance; explicit model endpoints remain visible", () => {
  const custom = { ...model, isCustom: true, isBuiltin: false, compat: { store: false, extra: 1 } };
  assert.deepEqual(inheritedCompat(provider, custom), { store: false });
  const fields = modelDraft(provider, custom);
  assert.deepEqual(fields.compat, { extra: { value: 1 } });
  assert.deepEqual(modelPatch(fields, provider, custom, [], t), {});
  const inferred = { ...provider, config: {} };
  assert.equal(modelDraft(inferred, custom).baseUrl, baseUrl);
});

test("built-in model changes preserve other price overrides without sending connection fields", () => {
  const builtin = { ...model, override: { cost: { input: 1 } }, promptCache: { short: 10 } };
  const draft = modelDraft(provider, builtin);
  draft.baseUrl = "https://another.example.test";
  draft.cost.output = "3";
  draft.advanced.promptCache = "";
  assert.deepEqual(modelPatch(draft, provider, builtin, [], t), {
    cost: { input: 1, output: 3 },
    promptCache: null,
  });
});

test("invalid counts, negative cost, missing inputs and non-object JSON do not become patches", () => {
  const draft = { ...modelDraft(provider), id: "test" };
  for (const maxTokens of ["-1", "0", "1.5", "9007199254740992"])
    assert.throws(
      () => modelPatch({ ...draft, maxTokens }, provider, undefined, [], t),
      /positive integers/,
    );
  assert.throws(
    () => modelPatch({ ...draft, input: [] }, provider, undefined, [], t),
    /input type/,
  );
  assert.throws(
    () =>
      modelPatch({ ...draft, cost: { ...draft.cost, input: "-1" } }, provider, undefined, [], t),
    /non-negative/,
  );
  assert.throws(
    () =>
      modelPatch(
        { ...draft, advanced: { ...draft.advanced, promptCache: "[]" } },
        provider,
        undefined,
        [],
        t,
      ),
    /JSON object/,
  );
});

test("catalog matching preserves IDs and limits API-specific thinking maps to compatible references", () => {
  const draft = { ...modelDraft(provider), id: "local-model" };
  const candidate: BuiltinModelCandidate = {
    providerId: "other",
    modelId: "source",
    api,
    name: "Source",
    reasoning: true,
    contextWindow: 1024,
    maxTokens: 512,
    input: ["text", "image"],
    tier: "exact",
    diffs: [
      {
        field: "thinkingLevelMap",
        value: { high: "max", off: null },
        applicable: true,
        checked: true,
        same: false,
        currentText: "",
        referenceText: "",
      },
    ],
  };
  const matched = applyCandidate(draft, candidate, api);
  assert.equal(matched.id, draft.id);
  assert.equal(matched.thinkingLevels?.off.enabled, false);
  assert.equal(matched.thinkingLevels?.low.enabled, true);
  assert.equal(matched.thinkingLevels?.high.mappedTo, "max");
  assert.equal(matched.thinkingLevels?.xhigh.enabled, false);
  assert.equal(applyCandidate(draft, candidate, "another").thinkingLevels, undefined);
});

test("thinking level labels distinguish singular option from plural config object with exact keys", () => {
  assert.equal(labels["zh-CN"].thinkingLevel, "thinkingLevel");
  assert.equal(labels["zh-CN"].thinkingLevels, "thinkingLevels");
  assert.equal(labels.en.thinkingLevel, "thinkingLevel");
  assert.equal(labels.en.thinkingLevels, "thinkingLevels");
});
