import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  BuiltinFieldDiff,
  BuiltinModelCandidate,
  CompatFieldInfo,
  ModelDetail,
  ProviderSummary,
} from "@eevee/protocol";
import {
  configuredProviders,
  connectionDefaults,
  headerRows,
  headerValues,
  providerBaseUrlError,
  providerConfigPatch,
} from "../provider-form.ts";
import {
  buildCompatPayload,
  compatDraftFrom,
  compatDraftKeys,
  compatFieldText,
  removeCompatKey,
  setCompatText,
  setCompatValue,
} from "./compat-draft.ts";
import {
  emptyThinkingLevels,
  inheritedCompat,
  matchModelFields,
  modelFields,
  modelPatch,
} from "./model-form.ts";
import { providerPresetForUrl, providerSlugFromUrl } from "./provider-presets.ts";

const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, imageOutput: 0 };
const diff = (field: BuiltinFieldDiff["field"], value: unknown): BuiltinFieldDiff => ({
  field,
  applicable: true,
  checked: true,
  same: false,
  currentText: "",
  referenceText: "{}",
  value,
});
function detail(x: Partial<ModelDetail>): ModelDetail {
  return {
    provider: "p",
    id: "m",
    name: "M",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    reasoning: false,
    input: ["text"],
    contextWindow: 200_000,
    maxTokens: 64_000,
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
    available: true,
    isCustom: false,
    isBuiltin: true,
    hasOverride: false,
    supportedThinkingLevels: [],
    thinkingLevels: emptyThinkingLevels(),
    ...x,
  };
}

test("create patch includes only changed metadata and rejects non-positive counts or bad inputs", () => {
  const f = { ...modelFields(), id: " model-id ", maxTokens: "1024", reasoning: true };
  f.thinkingLevels = emptyThinkingLevels();
  assert.deepEqual(modelPatch(f), {
    id: "model-id",
    maxTokens: 1024,
    reasoning: true,
    thinkingLevels: f.thinkingLevels,
    cost: ZERO,
  });
  assert.throws(() => modelPatch({ ...f, maxTokens: "0" }), /positive integers/);
  assert.throws(() => modelPatch({ ...f, maxTokens: "-1" }), /positive integers/);
  assert.throws(() => modelPatch({ ...f, input: [] }), /input type/);
});

test("catalog auto-fill keeps the requested ID and applies cost/thinking/compat diffs", () => {
  const base: Omit<BuiltinModelCandidate, "api" | "tier" | "diffs"> = {
    providerId: "p",
    modelId: "ref",
    name: "Ref",
    contextWindow: 64_000,
    maxTokens: 4_096,
    input: ["text", "image"],
    reasoning: true,
  };
  const rich = matchModelFields(
    { ...modelFields(), id: "custom" },
    {
      ...base,
      api: "anthropic-messages",
      tier: "fuzzy",
      diffs: [
        diff("cost", { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, imageOutput: 30 }),
        diff("thinkingLevelMap", { off: null, high: "xhigh" }),
        diff("compat", { thinkingFormat: "openrouter" }),
      ],
    },
  );
  assert.deepEqual(rich.cost, {
    input: "3",
    output: "15",
    cacheRead: "0.3",
    cacheWrite: "3.75",
    imageOutput: "30",
  });
  assert.deepEqual(rich.thinkingLevels?.high, {
    enabled: true,
    mappedTo: "xhigh",
    inherited: false,
  });
  assert.equal(rich.thinkingLevels?.off.enabled, false);
  assert.deepEqual(modelPatch(rich).compat, { thinkingFormat: "openrouter" });
});

test("modelPatch sends changed fields, clears removed ones with null, and rejects bad JSON", () => {
  const provider = {
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    config: { api: "anthropic-messages" },
  };
  const f = { ...modelFields(undefined, provider), id: "m2", api: "openai-completions" };
  f.cost = { input: "2", output: "8", cacheRead: "1", cacheWrite: "2", imageOutput: "40" };
  f.advanced.inputLimits = '{"maxImageBytes": 100}';
  f.compat = { values: { supportsStrictMode: false }, pending: {} };
  const patch = modelPatch(f, undefined, { provider });
  assert.equal(patch.api, "openai-completions");
  assert.deepEqual(patch.cost, {
    input: 2,
    output: 8,
    cacheRead: 1,
    cacheWrite: 2,
    imageOutput: 40,
  });
  assert.deepEqual(patch.compat, { supportsStrictMode: false });
  assert.deepEqual(patch.inputLimits, { maxImageBytes: 100 });
});

test("editing an existing model shows its own endpoint even when it matches the catalog endpoint", () => {
  const model = detail({ isCustom: true, isBuiltin: false });
  const provider = { api: model.api, baseUrl: model.baseUrl, config: {} };
  const fields = modelFields(model, provider);
  assert.equal(fields.api, model.api);
  assert.equal(fields.baseUrl, model.baseUrl);
  assert.deepEqual(modelPatch(fields, model, { provider }), {});
});

test("inheritedCompat separates provider values from model-owned overrides", () => {
  const provider = {
    api: "openai-completions",
    baseUrl: "",
    config: { compat: { thinkingFormat: "openrouter" } },
  };
  const custom = detail({ isCustom: true, compat: { thinkingFormat: "openrouter", store: false } });
  assert.deepEqual(modelFields(custom, provider).compat.values, { store: false });
  assert.deepEqual(inheritedCompat(undefined, provider), { thinkingFormat: "openrouter" });
});

const FIELDS: CompatFieldInfo[] = [
  { key: "supportsStrictMode", kind: "boolean" },
  { key: "thinkingFormat", kind: "enum", options: ["openrouter", "zai"] },
  { key: "maxTokensField", kind: "number" },
  { key: "openRouterRouting", kind: "json" },
  { key: "paramMap", kind: "stringMap" },
];

test("compat draft preserves keys, pending text parses per kind, and set/remove clears pending", () => {
  const draft = compatDraftFrom({ thinkingFormat: "openrouter", extra: { a: 1 } });
  assert.deepEqual(compatDraftKeys(draft), ["thinkingFormat", "extra"]);
  let d = setCompatText(
    compatDraftFrom({ supportsStrictMode: true }),
    "supportsStrictMode",
    '{"x":1}',
  );
  d = setCompatText(d, "maxTokensField", "12.5");
  assert.deepEqual(buildCompatPayload(d, FIELDS), {
    supportsStrictMode: { x: 1 },
    maxTokensField: 12.5,
  });
  const v = setCompatValue(
    setCompatText(compatDraftFrom(), "thinkingFormat", "pending"),
    "thinkingFormat",
    "zai",
  );
  assert.deepEqual(v.pending, {});
  assert.deepEqual(buildCompatPayload(removeCompatKey(v, "thinkingFormat"), FIELDS), {});
});

test("compat errors are labeled; stringMap parses key=value lines", () => {
  assert.throws(
    () => buildCompatPayload(setCompatText(compatDraftFrom(), "maxTokensField", "abc"), FIELDS),
    /valid number/,
  );
  assert.throws(
    () => buildCompatPayload(setCompatText(compatDraftFrom(), "thinkingFormat", "{oops"), FIELDS),
    /valid JSON/,
  );
  const draft = setCompatText(compatDraftFrom(), "paramMap", " a = 1 \nb=2\n");
  assert.deepEqual(buildCompatPayload(draft, FIELDS), { paramMap: { a: "1", b: "2" } });
  assert.equal(compatFieldText("stringMap", { a: "1", b: "2" }), "a=1\nb=2");
});

test("provider presets pick a supported API, omit unsupported ones, and slugify names", () => {
  assert.deepEqual(providerPresetForUrl("https://api.openai.com/v1", ["openai-responses"]), {
    name: "OpenAI",
    slug: "openai",
    api: "openai-responses",
  });
  assert.equal(
    providerPresetForUrl("https://api.openai.com/v1", ["openai-completions"])?.api,
    "openai-completions",
  );
  assert.equal(
    providerPresetForUrl("https://proxy.example.com/v1", ["openai-completions"]),
    undefined,
  );
  assert.deepEqual(providerPresetForUrl("https://api.anthropic.com", ["openai-completions"]), {
    name: "Anthropic",
    slug: "anthropic",
  });
});

test("preset suggestions avoid built-in and configured provider IDs", () => {
  const taken = new Set(["openai", "openai-custom"]);
  assert.equal(
    providerPresetForUrl("https://api.openai.com/v1", ["openai-responses"], taken)?.slug,
    "openai-custom-2",
  );
  assert.equal(
    providerPresetForUrl("https://api.anthropic.com", [], new Set(["anthropic"]))?.slug,
    "anthropic-custom",
  );
});

test("connectionDefaults isolates custom providers and validates base URLs", () => {
  assert.deepEqual(
    connectionDefaults({
      kind: "custom",
      baseUrl: "http://127.0.0.1:8317",
      api: "openai-responses",
      config: { baseUrl: "http://127.0.0.1:8317", api: "openai-responses" },
    }),
    { baseUrl: undefined, api: undefined },
  );
  assert.deepEqual(
    connectionDefaults(
      {
        kind: "builtin",
        baseUrl: "https://proxy.test",
        api: "openai-completions",
        config: { baseUrl: "https://proxy.test", api: "openai-completions" },
      },
      { baseUrl: "https://api.anthropic.com", apis: ["anthropic-messages"] },
    ),
    { baseUrl: "https://api.anthropic.com", api: "anthropic-messages" },
  );

  assert.equal(providerBaseUrlError("", true), "Base URL is required.");
  assert.equal(providerBaseUrlError("", false), undefined);
  assert.match(providerBaseUrlError("ftp://x.test", true) ?? "", /http:\/\/ or https:\/\//);
  assert.equal(providerBaseUrlError("http://127.0.0.1:8317/v1", true), undefined);
});

test("provider patches compare the normalized draft with the saved configuration", () => {
  const initial = { name: "CPA", baseUrl: "http://127.0.0.1:8317", api: "openai-responses" };
  const fields = { ...initial, authHeader: undefined, headers: {}, compat: {} };
  assert.deepEqual(providerConfigPatch(fields, initial), {});
  assert.deepEqual(
    providerConfigPatch(
      {
        ...fields,
        baseUrl: " http://127.0.0.1:8317/v1 ",
        authHeader: true,
        compat: { store: false },
      },
      { ...initial, headers: { "X-Old": "1" } },
    ),
    {
      baseUrl: "http://127.0.0.1:8317/v1",
      authHeader: true,
      headers: null,
      compat: { store: false },
    },
  );
  assert.deepEqual(
    providerConfigPatch(
      { ...fields, api: "" },
      { ...initial, authHeader: false, compat: { store: false } },
    ),
    { api: null, authHeader: null, compat: null },
  );
});

test("the provider list also includes a targeted sign-in, sorted and searchable", () => {
  const item = (
    id: string,
    name: string,
    kind: ProviderSummary["kind"],
    configured: boolean,
    hasOverride = false,
  ): ProviderSummary => ({
    id,
    name,
    kind,
    configured,
    ...(hasOverride ? { hasConfigOverride: true } : {}),
    modelCount: 0,
    authMethods: { oauth: false, apiKey: true, apiKeyLogin: false },
  });
  const providers = [
    item("a", "Amber", "builtin", false),
    item("o", "Ochre", "builtin", false, true),
    item("u", "Umber", "custom", false),
    item("z", "Zen", "custom", true),
    item("c", "Cobalt", "builtin", true),
  ];
  assert.deepEqual(
    configuredProviders(providers, "").map(({ id }) => id),
    ["c", "o", "u", "z"],
  );
  assert.deepEqual(
    configuredProviders(providers, "", "a").map(({ id }) => id),
    ["a", "c", "o", "u", "z"],
  );
  assert.deepEqual(
    configuredProviders(providers, "zen", "a").map(({ id }) => id),
    ["z"],
  );
});

test("headers round-trip, reject duplicates, and guard redacted secrets", () => {
  const rows = headerRows({ "X-Trace": "test" });
  assert.deepEqual(headerValues([...rows, { id: 1, name: "", value: "" }]), { "X-Trace": "test" });
  assert.throws(() => headerValues([...rows, { id: 1, name: "x-trace", value: "v" }]), /Duplicate/);
  const preserved = { "X-Api-Key": "[REDACTED]" };
  assert.deepEqual(
    headerValues(headerRows(preserved), (k) => k, preserved),
    preserved,
  );
  assert.throws(
    () => headerValues(headerRows({ "X-New": "[REDACTED]" }), (k) => k, preserved),
    /real value/,
  );
});

test("a new provider is named after its host", () => {
  const names = {
    "http://127.0.0.1:1234/v1": "127-0-0-1",
    "http://localhost:11434/v1": "localhost",
    "https://api.example.com/v1": "example",
    "https://www.example.com": "example",
    "https://gateway.example.com": "gateway",
    "not a url": "",
  };
  for (const [url, name] of Object.entries(names)) assert.equal(providerSlugFromUrl(url), name);
});
