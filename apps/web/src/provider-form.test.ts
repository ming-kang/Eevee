import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderSummary } from "@eevee/protocol";
import {
  configuredProviders,
  connectionDefaults,
  credentialSource,
  headerRows,
  headerValues,
  isJsonObject,
  jsonObject,
  modelDefaultPlaceholder,
  providerFieldPatch,
  providerFields,
} from "./provider-form.ts";

test("provider fields show effective values without saving them as new overrides", () => {
  const initial = providerFields({
    name: "Existing provider",
    baseUrl: "https://example.com",
    api: "openai-completions",
    config: { api: "openai-responses" },
    models: [],
  });
  assert.deepEqual(initial, {
    name: "Existing provider",
    baseUrl: "https://example.com",
    api: "openai-responses",
  });
  assert.deepEqual(providerFieldPatch(initial, initial), {});
  assert.deepEqual(providerFieldPatch({ ...initial, name: " Updated ", api: "" }, initial), {
    name: "Updated",
    api: null,
  });
});

test("connection defaults prefer the provider endpoint and only show uniform model defaults", () => {
  assert.deepEqual(
    connectionDefaults({
      name: "Gateway",
      baseUrl: "https://example.com",
      models: [
        { api: "openai-completions", baseUrl: "https://example.net" },
        { api: "openai-responses", baseUrl: "https://example.net" },
      ],
    }),
    { baseUrl: "https://example.com", api: undefined },
  );
});

test("only configured or locally defined providers appear, sorted by name and searchable", () => {
  const item = (
    id: string,
    name: string,
    kind: ProviderSummary["kind"],
    configured: boolean,
    hasConfigOverride = false,
  ): ProviderSummary => ({
    id,
    name,
    kind,
    configured,
    ...(hasConfigOverride ? { hasConfigOverride } : {}),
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
    configuredProviders(providers, "zen").map(({ id }) => id),
    ["z"],
  );
});

test("headers round-trip, ignore empty rows, and reject invalid or duplicate names", () => {
  const rows = headerRows({ "X-Trace": "test" });
  assert.deepEqual(headerValues([...rows, { id: 1, name: "", value: "" }]), { "X-Trace": "test" });
  assert.throws(
    () => headerValues([...rows, { id: 1, name: "x-trace", value: "another" }]),
    /Duplicate/,
  );
  assert.throws(() => headerValues(headerRows({ "invalid name": "test" })), /valid HTTP header/);
});

test("redacted header placeholders pass through only for existing secrets", () => {
  const preserved = new Set(["x-api-key"]);
  const rows = headerRows({ "X-Api-Key": "[REDACTED]", "X-Other": "v" });
  assert.deepEqual(
    headerValues(rows, (key) => key, preserved),
    {
      "X-Api-Key": "[REDACTED]",
      "X-Other": "v",
    },
  );
  assert.throws(
    () => headerValues(headerRows({ "X-New": "[REDACTED]" }), (key) => key, preserved),
    /real value/,
  );
  assert.throws(() => headerValues(headerRows({ "X-New": "[REDACTED]" })), /real value/);
});

test("compatibility options accept objects or a blank reset", () => {
  assert.deepEqual(jsonObject('{"flag":false}', "Compat"), { flag: false });
  assert.equal(jsonObject(" ", "Compat"), null);
  assert.throws(() => jsonObject('["flag"]', "Compat"), /JSON object/);
  assert.equal(isJsonObject('{"a":1}'), true);
  assert.equal(isJsonObject("{bad"), false);
});

test("a stored credential takes precedence over a configured environment fallback", () => {
  const config = { apiKeyRef: "$GATEWAY_API_KEY" };
  assert.equal(credentialSource({ authSource: "auth.json", config }), "auth.json");
  assert.equal(credentialSource({ authSource: "models.json", config }), "$GATEWAY_API_KEY");
  assert.equal(credentialSource({ config }), undefined);
});

test("model defaults are hints, not provider settings", () => {
  const model = { baseUrl: "http://localhost:0", api: "faux" };
  const provider = { name: "Local review", models: [model] };
  assert.deepEqual(providerFields(provider), { name: "Local review", baseUrl: "", api: "" });
  assert.equal(
    modelDefaultPlaceholder(provider, "baseUrl"),
    "Override model default: http://localhost:0",
  );
  assert.equal(modelDefaultPlaceholder(provider, "api"), "Override model default: faux");
  assert.equal(
    modelDefaultPlaceholder({ ...provider, models: [model, { ...model, api: "other" }] }, "api"),
    "Set provider override",
  );
});
