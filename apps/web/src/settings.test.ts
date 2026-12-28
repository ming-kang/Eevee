import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { runInNewContext } from "node:vm";
import {
  type ConfigBundle,
  ProjectId,
  type ProjectUsageResponse,
  REDACTED_SECRET,
  type ThinkingLevel,
} from "@eevee/protocol";
import { filterCommands } from "./command-palette.ts";
import { settingsCommands } from "./global-commands-core.ts";
import { readLocale, translate, writeLocale } from "./i18n-core.ts";
import { proxySetting } from "./network-proxy-core.ts";
import { parseEnvText, pasteEnvRows, projectEnvFromRows } from "./project-env.ts";
import {
  configImportSummary,
  type Diagnostics,
  diagnosticsReport,
  excludedProviderAccounts,
  removedMcpOverrides,
} from "./settings-general-core.ts";
import {
  addedProviderNeedsDetail,
  attentionTarget,
  effectiveThinkingLevel,
  hasThinkingChoice,
  settingsLocation,
} from "./settings-models-core.ts";
import { lastUsageDays, usageCostLabel, usageReport } from "./settings-usage-core.ts";
import { resolveTheme, setFontSize, setProseFont } from "./theme.ts";

const PROJECT = ProjectId.parse("p-0b8f0c9e-3a55-4c1d-9d7a-6f1f3f0f4a21");

test("default and invalid theme preferences follow the OS with Paper", () => {
  assert.deepEqual(resolveTheme(undefined, false), {
    preference: "system",
    preset: "paper",
    scheme: "light",
  });
  assert.deepEqual(resolveTheme({ getItem: () => "invalid" }, true), {
    preference: "system",
    preset: "paper",
    scheme: "dark",
  });
});

test("reading preferences persist, apply immediately, and match the index.html boot script", (t) => {
  const dataset: DOMStringMap = {};
  const styles: Record<string, string> = {};
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const document = {
    documentElement: {
      dataset,
      style: { setProperty: (key: string, value: string) => (styles[key] = value) },
    },
  };
  for (const [key, value] of Object.entries({ document, window: { localStorage } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const boot = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(boot);
  const bootDataset: DOMStringMap = {};
  const bootStyles: Record<string, string> = {};
  const bootRoot = {
    lang: "",
    dataset: bootDataset,
    style: { setProperty: (key: string, value: string) => (bootStyles[key] = value) },
  };
  const bootContext = {
    document: { documentElement: bootRoot },
    localStorage,
    matchMedia: () => ({ matches: false }),
    navigator: { language: "zh-TW" },
  };
  for (const [proseFont, fontSize] of [
    ["sans", 14],
    ["wenkai", 15],
    ["mono", 18],
    ["sans", 20],
  ] as const) {
    const size = Math.min(20, Math.max(12, fontSize));
    setProseFont(proseFont);
    setFontSize(fontSize);
    assert.equal(values.get("eevee-prose-font"), proseFont);
    assert.equal(values.get("eevee-font-size"), String(size));
    assert.equal(dataset.theme, "light");
    assert.equal(dataset.proseFont, proseFont);
    assert.equal(dataset.fontSize, String(size));
    assert.equal(styles["--ev-reading-size"], `${size / 16}rem`);
    assert.equal(styles["--ev-code-size"], undefined);
    runInNewContext(boot, bootContext);
    assert.equal(bootDataset.theme, "light");
    assert.equal(bootDataset.proseFont, proseFont);
    assert.equal(bootDataset.fontSize, String(size));
    assert.equal(bootStyles["--ev-reading-size"], styles["--ev-reading-size"]);
    assert.equal(bootStyles["--ev-code-size"], undefined);
  }
  assert.equal(bootRoot.lang, readLocale(localStorage, "zh-TW"));
  writeLocale(localStorage, "en");
  runInNewContext(boot, bootContext);
  assert.equal(bootRoot.lang, "en");
  values.set("eevee-prose-font", "invalid");
  values.set("eevee-font-size", "invalid");
  values.set("eevee-theme-preset", "invalid");
  runInNewContext(boot, bootContext);
  assert.equal(bootDataset.themePreset, "paper");
  assert.equal(bootDataset.proseFont, "wenkai");
  assert.equal(bootDataset.fontSize, "15");
  assert.equal(bootStyles["--ev-reading-size"], "0.9375rem");
});

test("the settings palette has no global instruction editor in either language", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    const commands = settingsCommands(
      (key) => translate(locale, key),
      () => {},
    );
    assert.deepEqual(filterCommands(commands, "router instructions"), []);
    assert.deepEqual(filterCommands(commands, "指令"), []);
    assert.deepEqual(filterCommands(commands, "custom profile"), []);
  }
});

test("providers deep links land on provider management inside the merged Models section", () => {
  assert.deepEqual(settingsLocation("providers", "acme"), {
    tab: "models",
    modelView: "providers",
    target: "acme",
  });
  assert.deepEqual(settingsLocation("providers", undefined), {
    tab: "models",
    modelView: "providers",
    target: undefined,
  });
  assert.deepEqual(settingsLocation("models", undefined), {
    tab: "models",
    modelView: "daily",
    target: undefined,
  });
  assert.deepEqual(settingsLocation("general", "network"), {
    tab: "general",
    modelView: "daily",
    target: "network",
  });
});

test("attention actions are hidden where the fix is on screen and return to the right subview", () => {
  const daily = settingsLocation("models");
  const providers = settingsLocation("providers", "acme");
  const otherProvider = settingsLocation("providers", "demo");
  assert.equal(attentionTarget(daily, { section: "models" }), undefined);
  assert.equal(attentionTarget(daily, { section: "providers", provider: "acme" })?.target, "acme");
  assert.equal(attentionTarget(providers, { section: "providers", provider: "acme" }), undefined);
  assert.deepEqual(attentionTarget(otherProvider, { section: "providers", provider: "acme" }), {
    section: "providers",
    target: "acme",
  });
  assert.deepEqual(attentionTarget(providers, { section: "models" }), {
    section: "models",
    target: undefined,
  });
  assert.equal(attentionTarget(daily, {}), undefined);
});

test("adding a provider only detours through its detail when auth or models are still missing", () => {
  const base = {
    configured: true,
    authMethods: { apiKey: true, apiKeyLogin: true, oauth: false },
  };
  assert.equal(addedProviderNeedsDetail({ ...base, models: [{ id: "m" }] }), false);
  assert.equal(addedProviderNeedsDetail({ ...base, models: [] }), true);
  assert.equal(
    addedProviderNeedsDetail({
      ...base,
      configured: false,
      authMethods: { apiKey: false, apiKeyLogin: false, oauth: true },
      models: [{ id: "m" }],
    }),
    true,
  );
  assert.equal(
    addedProviderNeedsDetail({
      ...base,
      configured: false,
      authMethods: { apiKey: false, apiKeyLogin: false, oauth: false },
      models: [{ id: "m" }],
    }),
    false,
  );
});

test("thinking choices appear only for multi-level reasoning models and never invent levels", () => {
  const base = {
    provider: "openai",
    id: "gpt",
    name: "GPT",
    api: "openai-responses",
    contextWindow: 128_000,
    maxTokens: 8192,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    available: true,
  };
  const reasoning = {
    ...base,
    reasoning: true,
    supportedThinkingLevels: ["off", "low", "medium", "high", "max"] as ThinkingLevel[],
  };
  assert.equal(hasThinkingChoice(undefined), false);
  assert.equal(
    hasThinkingChoice({ ...base, reasoning: false, supportedThinkingLevels: ["off"] }),
    false,
  );
  assert.equal(hasThinkingChoice({ ...base, reasoning: true }), false);
  assert.equal(hasThinkingChoice({ ...reasoning, supportedThinkingLevels: ["off"] }), false);
  assert.equal(hasThinkingChoice(reasoning), true);
  assert.equal(hasThinkingChoice({ ...reasoning, supportedThinkingLevels: ["off", "max"] }), true);

  const choice = { provider: "openai", modelId: "gpt" };
  assert.equal(effectiveThinkingLevel(reasoning, choice), "off");
  assert.equal(effectiveThinkingLevel(reasoning, { ...choice, thinkingLevel: "max" }), "max");
  assert.equal(effectiveThinkingLevel(reasoning, { ...choice, thinkingLevel: "xhigh" }), "off");
  assert.equal(
    effectiveThinkingLevel({ ...reasoning, supportedThinkingLevels: ["low", "high"] }, choice),
    "low",
  );
});

test("palette commands keep direct Providers and Models destinations without extra model tabs", () => {
  const opened: [string, string | undefined][] = [];
  const commands = settingsCommands(
    (key) => translate("zh-CN", key),
    (tab, target) => opened.push([tab, target]),
  );
  const providers = commands.find((command) => command.id === "settings-providers");
  const models = commands.find((command) => command.id === "settings-models");
  assert.ok(providers && models);
  providers.run();
  models.run();
  assert.deepEqual(opened, [
    ["providers", undefined],
    ["models", undefined],
  ]);
  assert.deepEqual(
    filterCommands(commands, "供应商").map((c) => c.id),
    ["settings-providers"],
  );
  assert.ok(filterCommands(commands, "模型").some((c) => c.id === "settings-models"));
  assert.deepEqual(filterCommands(commands, "custom profile"), []);
});

test("a proxy without an address is off, and equivalent input counts as unchanged", () => {
  assert.equal(proxySetting({ url: " ", noProxy: "corp.example" }), null);
  assert.deepEqual(proxySetting({ url: "127.0.0.1:7890", noProxy: "" }), {
    url: "http://127.0.0.1:7890",
  });
  assert.deepEqual(
    proxySetting({ url: "http://127.0.0.1:7890", noProxy: " a.example, 10.0.0.1 " }),
    {
      url: "http://127.0.0.1:7890",
      noProxy: "a.example,10.0.0.1",
    },
  );
});

test("projectEnvFromRows reports the first invalid env row", () => {
  assert.deepEqual(projectEnvFromRows([{ id: 4, name: "", value: "orphan" }]), {
    issue: { rowId: 4, message: "Variable {count} needs a name.", params: { count: 1 } },
  });
  assert.deepEqual(projectEnvFromRows([{ id: 1, name: "1BAD", value: "x" }]), {
    issue: { rowId: 1, message: "Invalid variable name: {name}", params: { name: "1BAD" } },
  });
});

test("a pasted .env file reads the way Node reads it", () => {
  const text = [
    "# database",
    "DB_URL=postgres://localhost/app # local",
    "export TOKEN='a # b'",
    'GREETING="hello\\nworld"',
    'KEY="-----BEGIN-----',
    "abc",
    '-----END-----"',
    "EMPTY=",
    "not a variable",
  ].join("\r\n");
  assert.deepEqual({ ...parseEnvText(text) }, { ...parseEnv(text) });
});

test("pasting several variables fills existing names and replaces the blank row", () => {
  const rows = [
    { id: 0, name: "TOKEN", value: "old" },
    { id: 3, name: "", value: "" },
  ];
  assert.deepEqual(pasteEnvRows(rows, 3, "TOKEN=new\nDEBUG=1\n"), [
    { id: 0, name: "TOKEN", value: "new" },
    { id: 4, name: "DEBUG", value: "1" },
  ]);
  assert.equal(pasteEnvRows(rows, 3, "DEBUG"), undefined);
  assert.equal(pasteEnvRows(rows, 3, "no\nvariables"), undefined);
});

test("the local account reminder distinguishes stored logins from inline keys", () => {
  assert.deepEqual(
    excludedProviderAccounts([
      { id: "local", authSource: "auth.json" },
      { id: "inline", authSource: "models.json" },
      { id: "empty" },
    ]),
    ["local"],
  );
});

test("an import lists what it replaces, including what it would empty, and says when keys are missing", () => {
  const bundle: ConfigBundle = {
    version: 1,
    settings: {
      models: {
        router: { provider: "acme", modelId: "r" },
        workers: {
          Precise: { provider: "acme", modelId: "p" },
          Quick: { provider: "acme", modelId: "q" },
        },
      },
    },
    mcpServers: {},
    modelsConfig: { providers: { acme: { apiKey: REDACTED_SECRET } } },
  };
  const current: ConfigBundle = {
    version: 1,
    settings: {},
    mcpServers: { old: { command: "old" } },
    modelsConfig: {
      providers: { old: { models: [{ id: "x" }] }, acme: { modelOverrides: { y: {} } } },
    },
  };
  const summary = configImportSummary(bundle, current, []);
  assert.deepEqual(summary.parts, [
    { label: "Providers", names: ["acme"] },
    {
      label: "Model assignments",
      names: ["Router → acme/r", "Quick → acme/q", "Precise → acme/p"],
    },
    { label: "MCP servers", names: [] },
    { label: "Skill policies", names: [] },
    { label: "Provider configs removed", names: ["old"] },
    { label: "Model configs removed", names: ["old/x", "acme/y"] },
    { label: "MCP servers removed", names: ["old"] },
  ]);
  assert.deepEqual(summary.checkAuth, ["acme"]);
  assert.equal(summary.hasRedactions, true);
  const preserved = configImportSummary({ ...bundle, modelsConfig: undefined }, current, ["acme"]);
  assert.deepEqual(preserved.checkAuth, []);
  assert.equal(preserved.hasRedactions, false);
  assert.equal(
    preserved.parts.some(({ label }) => label.includes("configs removed")),
    false,
  );
});

test("import identifies orphan MCP overrides, not independent project servers", () => {
  assert.deepEqual(
    removedMcpOverrides(
      {
        old: { enabled: false },
        local: { command: "old" },
        keep: { enabled: true },
        remote: { url: "https://example.invalid" },
      },
      { keep: { command: "keep" } },
    ),
    ["old"],
  );
});

test("copied diagnostics name projects by id, not by title", () => {
  const report = diagnosticsReport(
    {
      health: { ok: true, engineVersion: "1.2.3" },
      system: {
        uptimeMs: 125_000,
        dataDir: "/data",
        projects: [{ id: PROJECT, title: "Secret plan", state: "not_open" }],
        recentLogs: ["started"],
      },
      mcp: { servers: {}, status: [{ name: "docs", status: "failed", error: "refused" }] },
    } as unknown as Diagnostics,
    "Browser/1",
  );
  assert.ok(report.startsWith("Eevee 1.2.3\n"));
  for (const line of ["Uptime: 2 min", PROJECT, "docs · failed · refused", "started"])
    assert.ok(report.includes(line), line);
  assert.ok(!report.includes("Secret plan"));
});

const metrics = (totalTokens: number, total: number) => ({
  input: totalTokens,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens,
  cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
});

test("usage adds projects up by model, role and day, and points out models without a price", () => {
  const none = { totalTokens: 0, cost: 0 };
  const response = (models: ProjectUsageResponse["usage"]["models"], date: string) => {
    const { totalTokens, cost } = Object.values(models)[0] ?? metrics(0, 0);
    const used = { totalTokens, cost: cost.total };
    return {
      projectId: PROJECT,
      usage: { models, tools: {} },
      byRole: { router: used, worker: none, compaction: none },
      daily: [{ date, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, ...used }],
    };
  };
  const report = usageReport([
    response({ "acme/large": metrics(100, 2) }, "2026-06-01"),
    response({ "acme/large": metrics(50, 1) }, "2026-06-01"),
    response({ "local/small": metrics(900, 0) }, "2026-06-02"),
  ]);
  assert.deepEqual(report.models, [
    { name: "acme/large", tokens: 150, cost: 3 },
    { name: "local/small", tokens: 900, cost: 0 },
  ]);
  assert.deepEqual([report.tokens, report.cost, report.unpriced], [1050, 3, true]);
  assert.deepEqual(report.roles, [{ name: "Router", tokens: 1050, cost: 3 }]);
  assert.deepEqual(report.daily, [
    { date: "2026-06-01", totalTokens: 150, cost: 3 },
    { date: "2026-06-02", totalTokens: 900, cost: 0 },
  ]);
  assert.deepEqual(
    [report.models[1], { tokens: 0, cost: 0 }, report.models[0]].map(
      (usage) => usage && usageCostLabel(usage, (key, params) => translate("en", key, params)),
    ),
    ["No price", "$0", "$3.00"],
  );
});

test("the usage chart covers exactly the chosen UTC days, filling gaps and ignoring old buckets", () => {
  const bucket = {
    input: 80,
    output: 40,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 120,
    cost: 0.15,
    turns: 1,
  };
  const days = lastUsageDays(
    [
      { ...bucket, date: "2026-05-20" },
      { ...bucket, date: "2026-06-01" },
      { ...bucket, date: "2026-06-03" },
    ],
    14,
    new Date("2026-06-03T00:30:00Z"),
  );
  assert.equal(days.length, 14);
  assert.deepEqual(days[0], { date: "2026-05-21", tokens: 0, cost: 0 });
  assert.deepEqual(days.slice(-3), [
    { date: "2026-06-01", tokens: 120, cost: 0.15 },
    { date: "2026-06-02", tokens: 0, cost: 0 },
    { date: "2026-06-03", tokens: 120, cost: 0.15 },
  ]);
});
