import assert from "node:assert/strict";
import test from "node:test";
import { modelDefaultPlaceholder, providerFieldPatch, providerFields } from "./provider-form.ts";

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
