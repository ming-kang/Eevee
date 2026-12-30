import assert from "node:assert/strict";
import test from "node:test";
import type { ModelInfo, ProviderSummary, ReadinessIssue } from "@eevee/protocol";
import { modelIssues, providerMatches, providerStep } from "../../providers/provider-list.ts";
import {
  bindings,
  groupedModels,
  mergeBindings,
  modelChanges,
  modelRequirement,
  roleUsage,
} from "./models.ts";

const choice = { provider: "studio", modelId: "small" };
const available: ModelInfo = {
  provider: choice.provider,
  id: choice.modelId,
  name: "Small",
  available: true,
  api: "local",
  reasoning: false,
  contextWindow: 128,
  maxTokens: 32,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const blank = bindings({});
const provider: ProviderSummary = {
  id: "studio",
  name: "Studio",
  configured: true,
  modelCount: 1,
  authMethods: { oauth: false, apiKey: true, apiKeyLogin: false },
};

test("new connections use the server auth result before returning to a role", () => {
  const created = { ...provider, kind: "custom" as const };
  assert.equal(providerStep({ ...created, configured: false }, new Set()), "authenticate");
  assert.equal(providerStep({ ...created, authSource: "headers" }, new Set()), "connected");
  assert.equal(
    providerStep({ ...created, configured: true, modelCount: 0 }, new Set()),
    "connected",
  );
  assert.equal(providerStep(provider, new Set([provider.id])), "authenticate");
});

test("setup needs a Router, one Worker and every configured model available", () => {
  const router = { ...blank, Router: choice };
  const ready = { ...router, Quick: choice };
  assert.equal(modelRequirement(blank, [available]), "router");
  assert.equal(modelRequirement(router, [available]), "worker");
  assert.equal(modelRequirement(ready, [available]), undefined);
  assert.equal(
    modelRequirement({ ...ready, Precise: { ...choice, modelId: "gone" } }, [available]),
    "unavailable",
  );
  assert.equal(modelRequirement(ready, [{ ...available, available: false }]), "unavailable");
});

test("one shared authentication problem is linked to its provider without dropping missing models or unset issues", () => {
  const auth: ReadinessIssue = {
    area: "auth",
    code: "provider_unauthenticated",
    message: "login",
    provider: "studio",
  };
  const missing: ReadinessIssue = {
    area: "worker_model",
    code: "model_unavailable",
    message: "missing",
    params: { provider: "studio", model: "old" },
  };
  const unset: ReadinessIssue = {
    area: "router_model",
    code: "model_unconfigured",
    message: "unset",
  };
  const issues = modelIssues([auth, { ...auth, role: "worker" }, missing, unset]);
  assert.deepEqual(issues.providers.get("studio"), [auth, missing]);
  assert.deepEqual(issues.other, [unset]);
  assert.deepEqual([...issues.unauthenticated], ["studio"]);
  assert.equal(modelIssues([missing]).unauthenticated.size, 0);
});

test("a connection round trip keeps unsaved role edits separate from saved references and new outside changes", () => {
  const previous = { ...blank, Router: choice, Quick: choice };
  const draft = { ...previous, Quick: null, Balanced: choice };
  const saved = { ...previous, Precise: choice };
  const merged = mergeBindings(previous, draft, saved);
  assert.deepEqual(merged, { ...draft, Precise: choice });
  assert.deepEqual(roleUsage(saved, merged, "studio"), {
    current: ["Router", "Quick", "Precise"],
    pending: ["Balanced"],
  });
  assert.deepEqual(roleUsage(saved, merged, "studio", "other"), { current: [], pending: [] });
  assert.deepEqual(modelChanges(previous, draft, saved).patch?.models, {
    workers: { Quick: null, Balanced: choice },
  });
  const newModel = { ...available, provider: "new" };
  assert.deepEqual([...groupedModels([available, newModel], "", "new").keys()], ["new", "studio"]);
});

test("provider search ranks exact IDs before partial matches, includes configured builtins but not custom endpoints", () => {
  const entries = [
    { ...provider, id: "studio-local", name: "Studio Local", configured: false },
    provider,
    { ...provider, id: "private", kind: "custom" as const },
  ];
  assert.deepEqual(
    providerMatches(entries, "STUDIO").map((p) => p.id),
    ["studio", "studio-local"],
  );
  assert.deepEqual(
    providerMatches(entries, "Studio-LOCAL").map((p) => p.id),
    ["studio-local"],
  );
  assert.deepEqual(providerMatches(entries, "missing"), []);
});
