import assert from "node:assert/strict";
import { test } from "node:test";
import { providerPresetForUrl, providerSlug, providerSlugFromUrl } from "./provider-presets.ts";

test("recognizes well-known provider hosts and picks a supported API", () => {
  assert.deepEqual(providerPresetForUrl("https://api.openai.com/v1", ["openai-responses"]), {
    name: "OpenAI",
    slug: "openai",
    api: "openai-responses",
  });
  assert.deepEqual(providerPresetForUrl("https://api.openai.com/v1", ["openai-completions"]), {
    name: "OpenAI",
    slug: "openai",
    api: "openai-completions",
  });
  assert.equal(
    providerPresetForUrl("https://api.anthropic.com", ["anthropic-messages"])?.api,
    "anthropic-messages",
  );
  assert.equal(
    providerPresetForUrl("https://generativelanguage.googleapis.com/v1beta", [
      "google-generative-ai",
    ])?.name,
    "Google AI",
  );
  assert.equal(
    providerPresetForUrl("https://api.deepseek.com", ["openai-completions"])?.slug,
    "deepseek",
  );
});

test("returns no preset for unknown or invalid hosts and omits unsupported APIs", () => {
  assert.equal(
    providerPresetForUrl("https://proxy.example.com/v1", ["openai-completions"]),
    undefined,
  );
  assert.equal(providerPresetForUrl("not a url", []), undefined);
  assert.deepEqual(providerPresetForUrl("https://api.anthropic.com", ["openai-completions"]), {
    name: "Anthropic",
    slug: "anthropic",
  });
});

test("slugs names and falls back to the host label", () => {
  assert.equal(providerSlug("  My Provider! "), "my-provider");
  assert.equal(providerSlug(""), "");
  assert.equal(providerSlugFromUrl("https://llm.internal.example:8443/v1"), "llm");
});
