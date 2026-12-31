import assert from "node:assert/strict";
import test from "node:test";
import {
  AssetId,
  type ConfigBundle,
  CreateProjectRequestSchema,
  EngineSettingsPatchSchema,
  type ModelInfo,
  type ProjectDetail,
  ProjectId,
  type ProjectUsageResponse,
  REDACTED_SECRET,
  UpdateProjectRequestSchema,
  validateWithSchema,
} from "@eevee/protocol";
import { type Draft, emptyDraft, readyFile } from "../../composer/draft-model.ts";
import { labels as settingsLabels } from "./labels.ts";
import {
  backupChanges,
  diagnosticsSummary,
  proxyChange,
  proxyDraft,
  proxyValue,
  removedOverrides,
} from "./maintenance.ts";
import { bindings, groupedModels, levels, modelChanges, selectModel } from "./models.ts";
import { assetBlock, projectChanges, projectConflict, projectForm } from "./project.ts";
import { usageReport } from "./usage.ts";

const projectId = ProjectId.parse("p-43e621adb6");
const project: ProjectDetail = {
  id: projectId,
  title: "Local",
  createdAt: 1,
  updatedAt: 1,
  workspaceRevision: 7,
  workspaces: [{ key: "ws-1", path: "/one", binding: 1 }],
  workDir: "/state/work",
  sharedInstructions: "Shared",
  env: { VERSION: "1" },
};
const model: ModelInfo = {
  provider: "studio",
  id: "cobalt",
  name: "Cobalt",
  available: true,
  reasoning: true,
  api: "local",
  contextWindow: 128,
  maxTokens: 32,
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  supportedThinkingLevels: ["off", "medium", "high"],
};
const choice = { provider: "studio", modelId: "cobalt", thinkingLevel: "high" } as const;

test("editing roles patches only changed slots and protects a concurrent choice", () => {
  const base = bindings({ models: { workers: { Quick: choice, Precise: choice } } });
  const latest = { ...base, Balanced: choice };
  const next = { ...base, Router: choice, Quick: null };
  const { patch } = modelChanges(base, next, latest);
  assert.deepEqual(patch, { models: { router: choice, workers: { Quick: null } } });
  assert.ok(validateWithSchema(EngineSettingsPatchSchema, patch).ok);
  assert.equal(
    modelChanges(base, next, { ...latest, Quick: { ...choice, modelId: "new" } }).conflict,
    "Quick",
  );
  assert.deepEqual(modelChanges(base, next, next).patch, { models: {} });
});

test("picker filters available provider/model pairs and never carries an unsupported effort", () => {
  const other = { ...model, provider: "other" };
  const groups = groupedModels([model, other, { ...model, available: false }], "coB alt studio");
  assert.deepEqual([...groups], [["studio", [model]]]);
  assert.deepEqual(levels({ ...model, reasoning: false }), []);
  assert.deepEqual(selectModel(model, choice), choice);
  assert.deepEqual(selectModel({ ...model, supportedThinkingLevels: ["low"] }, choice), {
    ...choice,
    thinkingLevel: "low",
  });
  assert.deepEqual(selectModel({ ...other, reasoning: false }, choice), {
    provider: "other",
    modelId: "cobalt",
  });
});

test("workspace moves retain identity; replacements drop it and use the original revision", () => {
  const base = projectForm(project, "eevee", true);
  const move = (choice?: "move" | "replace") =>
    projectChanges(
      base,
      { ...base, rows: base.rows.map((row) => ({ ...row, value: "/two", choice })) },
      "en",
    );
  assert.equal(move().valid, false);
  const moved = move("move");
  assert.deepEqual(moved.patch, {
    workspaces: { revision: 7, roots: [{ key: "ws-1", path: "/two" }] },
  });
  assert.equal(moved.removed.length, 0);
  assert.equal(moved.moved.length, 1);
  const replaced = move("replace");
  assert.equal(replaced.removed.length, 1);
  assert.deepEqual(replaced.patch, { workspaces: { revision: 7, roots: [{ path: "/two" }] } });
  assert.ok(validateWithSchema(UpdateProjectRequestSchema, replaced.patch).ok);
  assert.equal(projectConflict(base, moved.patch, { ...project, workspaceRevision: 8 }), true);
  const cleared = projectChanges(base, { ...base, rows: [] }, "en");
  assert.equal(cleared.valid, true);
  assert.deepEqual(cleared.patch, { workspaces: { revision: 7, roots: [] } });
  assert.ok(validateWithSchema(UpdateProjectRequestSchema, cleared.patch).ok);
  assert.ok(validateWithSchema(CreateProjectRequestSchema, { workspaces: [] }).ok);
});

test("unloaded environment cannot be cleared; concurrent changes block only overlapping edits", () => {
  const base = projectForm(project, "eevee", false);
  const { patch } = projectChanges(base, { ...base, variables: [], instructions: "" }, "en");
  assert.deepEqual(patch, { sharedInstructions: null });
  assert.equal(projectConflict(base, patch, { ...project, env: { VERSION: "2" } }), false);
  assert.equal(projectConflict(base, patch, { ...project, sharedInstructions: "other" }), true);
  const loaded = projectForm(project, "eevee", true);
  const clear = projectChanges(loaded, { ...loaded, variables: [] }, "en").patch;
  assert.deepEqual(clear, { env: null });
  assert.equal(projectConflict(loaded, clear, { ...project, env: { VERSION: "2" } }), true);
  assert.deepEqual(projectChanges(loaded, { ...loaded, icon: "local" }, "en").patch, {});
});

test("deletion is blocked for all four draft locations, pending uploads, reads and failed storage", () => {
  const file = readyFile({
    kind: "asset",
    assetId: AssetId.from(1),
    name: "local.txt",
    size: 1,
    mimeType: "text/plain",
  });
  const empty = emptyDraft();
  const referenced = { ...empty, attachments: [file] };
  const previous: Draft = { ...empty, returned: { id: 1, mode: "followUp", previous: referenced } };
  const free = { draft: empty, sending: false };
  assert.equal(assetBlock(free, "a-1"), undefined);
  for (const state of [
    { loading: true },
    { unsaved: true },
    { sending: true },
    {
      draft: {
        ...empty,
        attachments: [{ localId: "n", status: "uploading" as const, name: "upload", size: 1 }],
      },
    },
  ]) {
    assert.equal(assetBlock({ ...free, ...state }, "a-1"), "unknown");
  }
  for (const state of [
    { draft: referenced },
    { draft: previous },
    { outbox: referenced },
    { outbox: previous },
  ]) {
    assert.equal(assetBlock({ ...free, ...state }, "a-1"), "referenced");
    assert.equal(assetBlock({ ...free, ...state }, "other"), undefined);
  }
});

test("proxy clearing and bypass parsing do not write unrelated settings", () => {
  assert.equal(proxyValue({ enabled: false, url: "  ", noProxy: "localhost" }), null);
  assert.deepEqual(proxyValue({ enabled: true, url: " localhost:4500 ", noProxy: " a, b  , c " }), {
    url: "http://localhost:4500",
    noProxy: "a,b,c",
  });
});

test("disabling a proxy clears the Engine setting without losing this session’s draft", () => {
  const saved = { url: "http://user:password@host:8888", noProxy: "local, test" };
  const base = proxyDraft(saved);
  const off = { ...base, enabled: false };
  assert.deepEqual(proxyChange(base, off, saved), { patch: { proxy: null } });
  assert.deepEqual(proxyChange(base, off, undefined), { patch: null });
  assert.deepEqual(proxyChange(base, off, { url: "http://different" }), { conflict: true });
  const draft = proxyDraft(undefined, saved);
  assert.deepEqual(draft, off);
  assert.deepEqual(proxyChange(draft, { ...draft, enabled: true }, undefined), {
    patch: { proxy: { url: saved.url, noProxy: "local,test" } },
  });
  assert.deepEqual(proxyDraft(undefined), { enabled: false, url: "" });
  for (const url of ["", "  ", "socks5://host", "http://proxy/path"]) {
    assert.equal(proxyValue({ enabled: true, url }), undefined);
  }
});

test("import preview distinguishes absent provider definitions and pruned overrides", () => {
  const before: ConfigBundle = {
    version: 1,
    settings: {},
    modelsConfig: { providers: { studio: { name: "studio" } } },
    skillsPolicy: { a: "model" },
    mcpServers: { tool: { command: "test" } },
  };
  const next: ConfigBundle = {
    version: 1,
    settings: { proxy: { url: REDACTED_SECRET }, models: { router: choice } },
    mcpServers: {},
  };
  const diff = backupChanges(next, before, []);
  assert.deepEqual(diff.removedProviders, []);
  assert.deepEqual(diff.missing, ["studio"]);
  assert.equal(diff.masked, true);
  assert.deepEqual(diff.removedSkills, ["a"]);
  assert.deepEqual(
    removedOverrides({ tool: { enabled: false }, custom: { command: "test" } }, ["tool", "custom"]),
    ["tool"],
  );
  assert.deepEqual(
    backupChanges({ ...next, modelsConfig: { providers: {} } }, before, []).removedProviders,
    ["studio"],
  );
});

test("diagnostics summary excludes paths, names, credentials and log lines", () => {
  const text = diagnosticsSummary(
    "1.0",
    {
      uptimeMs: 60000,
      dataDir: "private-dir",
      recentLogs: ["private-log"],
      projects: [
        {
          id: "p",
          title: "private-name",
          state: "active",
          configStatus: { desiredGeneration: 2, appliedGeneration: 1, failed: true },
        },
      ],
    },
    1,
    2,
  );
  assert.doesNotMatch(text, /private/);
  assert.match(text, /Failed settings: 1/);
});

test("usage includes tools once, distinguishes unknown prices and separates daily UTC windows from totals", () => {
  const metrics = { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
  const response: ProjectUsageResponse = {
    projectId,
    usage: {
      models: { local: { ...metrics, totalTokens: 3, cost: { ...metrics, total: 0 } } },
      tools: { tree: { ...metrics, totalTokens: 2, cost: { ...metrics, total: 1 } } },
    },
    daily: [{ ...metrics, date: "2026-12-25", turns: 1, cost: 1, totalTokens: 5 }],
    byRole: {
      router: { totalTokens: 3, cost: 0 },
      worker: { totalTokens: 2, cost: 1 },
      compaction: { totalTokens: 0, cost: 0 },
    },
  };
  const report = usageReport([response, response], 2, new Date("2026-12-28T01:00:00+08:00"));
  assert.deepEqual(report.total, { tokens: 10, cost: 2, unpriced: true });
  assert.deepEqual(
    report.daily.map((row) => row.date),
    ["2026-12-26", "2026-12-27"],
  );
  assert.equal(report.period.tokens, 0);
  assert.equal(report.roles.router.tokens, 6);
});

test("model role thinking level label keeps the English display spelling", () => {
  assert.equal(settingsLabels["zh-CN"].thinkingLevel, "ThinkingLevel");
  assert.equal(settingsLabels.en.thinkingLevel, "ThinkingLevel");
});
