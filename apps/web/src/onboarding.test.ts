import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo, ModelProfilesDocument } from "@eevee/protocol";
import { directoryName, isBroadDirectory, resolveProjectTitle } from "./directory-browser-core.ts";
import { checkFields, FieldErrors } from "./form-errors.ts";
import { translate } from "./i18n-core.ts";
import { mcpConfigFromForm, mcpFormFromConfig } from "./mcp/form.ts";
import { validateCustomProfiles } from "./model-profiles-core.ts";
import {
  firstUnfinishedStep,
  isModelAvailable,
  onboardingPhase,
  onboardingProfiles,
  readOnboardingDraft,
  saveOnboardingProfiles,
  shownStep,
  writeOnboardingDraft,
} from "./onboarding-core.ts";
import { parseHeaders } from "./provider-form.ts";
import { modelFields, modelPatch } from "./providers/model-form.ts";

const t = translate.bind(undefined, "en");
const failedFields = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof FieldErrors) return Object.keys(error.fields);
    throw error;
  }
  return [];
};
const models = [{ provider: "local", id: "small" }] as ModelInfo[];

test("home folders and drive roots are pointed out, folders inside them are not", () => {
  const home = [
    "/",
    "~",
    "~/",
    "/root",
    "/home/ada",
    "/Users/ada/",
    "C:\\",
    "d:",
    "C:\\Users\\Ada",
  ];
  const inside = ["", "~/code", "/home/ada/app", "/srv", "C:\\code", "C:/Users/Ada/app"];
  assert.deepEqual(home.filter(isBroadDirectory), home);
  assert.deepEqual(inside.filter(isBroadDirectory), []);
});

test("a project is named after its directory on Windows, UNC and POSIX", () => {
  for (const [path, name] of [
    ["C:\\Projects\\Eevee", "Eevee"],
    ["C:\\Projects\\Eevee\\", "Eevee"],
    ["C:/Projects/Eevee//", "Eevee"],
    ["  C:\\Projects\\我的 笔记\\ ", "我的 笔记"],
    ["C:\\", "C:"],
    ["d:", "d:"],
    ["\\\\server\\share\\docs\\", "docs"],
    ["\\\\server\\share\\", "share"],
    ["\\\\server", ""],
    ["/home/dev/notes/", "notes"],
    ["/home/dev/a\\b", "a\\b"],
    ["~/notes", "notes"],
    ["/", ""],
    ["~", ""],
    ["..", ""],
    ["", ""],
  ] as const)
    assert.equal(directoryName(path), name, path);
});

test("a typed name survives a directory change, and clearing it falls back to the directory", () => {
  assert.equal(resolveProjectTitle(undefined, "/work/first"), "first");
  assert.equal(resolveProjectTitle(undefined, "/work/second"), "second");
  assert.equal(resolveProjectTitle(" Notes ", "/work/second"), "Notes");
  assert.equal(resolveProjectTitle("  ", "/work/second"), "second");
});

const small = { provider: "local", modelId: "small" };
const gone = { provider: "gone", modelId: "small" };
const noProfiles = { profiles: [] } as unknown as ModelProfilesDocument;
const withProfile = (id: string, model = small): ModelProfilesDocument => ({
  ...noProfiles,
  profiles: [{ id, description: "Work", model }],
});

test("only a first visit preloads setup before the project list arrives", () => {
  assert.equal(onboardingPhase(undefined, null), "preload");
  assert.equal(onboardingPhase(undefined, "p-12345678"), "wait");
  assert.equal(onboardingPhase(undefined, "p-12345678-1234-4000-8000-123456789abc"), "wait");
  assert.equal(onboardingPhase(true, null), "wait");
  assert.equal(onboardingPhase(false, "p-deleted"), "ready");
  assert.equal(onboardingPhase(false, null), "ready");
});

test("setup asks for a provider, the Router model, a Worker profile, then the project", () => {
  assert.equal(firstUnfinishedStep([], small, withProfile("Balanced")), "providers");
  assert.equal(firstUnfinishedStep(models, undefined, noProfiles), "router");
  assert.equal(firstUnfinishedStep(models, gone, withProfile("Balanced")), "router");
  assert.equal(firstUnfinishedStep(models, small, noProfiles), "workers");
  assert.equal(firstUnfinishedStep(models, small, withProfile("Balanced", gone)), "workers");
  assert.equal(firstUnfinishedStep(models, small, withProfile("Mine")), "project");
});

test("setup starts with providers and reopens where it was left, but never past an unfinished step", () => {
  assert.equal(shownStep(undefined, "router"), "providers");
  assert.equal(shownStep(undefined, "project"), "project");
  assert.equal(shownStep("providers", "project"), "providers");
  assert.equal(shownStep("project", "router"), "router");
});

test("Balanced starts with the Router model until a Worker profile is usable", () => {
  const chosen = (...args: Parameters<typeof onboardingProfiles>) =>
    Object.fromEntries(onboardingProfiles(...args).rows.map(({ id, model }) => [id, model]));
  const suggested = { Quick: null, Balanced: small, Precise: null };
  assert.deepEqual(chosen(noProfiles, {}, small, models), suggested);
  assert.deepEqual(chosen(withProfile("Balanced", gone), {}, small, models), suggested);
  assert.equal(chosen(withProfile("Quick"), {}, small, models).Balanced, null);
  assert.equal(onboardingProfiles(noProfiles, { Balanced: null }, small, models).ready, false);
  assert.equal(onboardingProfiles(withProfile("Mine"), {}, small, models).ready, true);
});

test("saving setup keeps custom profiles and ones it could not show", () => {
  const stored: ModelProfilesDocument = {
    ...noProfiles,
    profiles: [...withProfile("Precise", gone).profiles, ...withProfile("Mine").profiles],
  };
  const picked = { Quick: small };
  const { rows } = onboardingProfiles(stored, picked, small, models);
  assert.deepEqual(
    saveOnboardingProfiles(stored, rows, picked).profiles.map(({ id, model }) => [id, model]),
    [
      ["Quick", small],
      ["Precise", gone],
      ["Mine", small],
    ],
  );
});

test("setup resumes from storage and ignores damaged values", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const draft = { step: "project", directory: "/work/notes", title: "Notes" } as const;
  assert.deepEqual(readOnboardingDraft(storage), {});
  writeOnboardingDraft(draft, storage);
  assert.deepEqual(readOnboardingDraft(storage), draft);
  writeOnboardingDraft(undefined, storage);
  assert.equal(values.size, 0);
  for (const broken of ["{", "null", "[]", '{"directory":" "}', '{"directory":3,"step":"gone"}'])
    assert.deepEqual(readOnboardingDraft({ getItem: () => broken }), {}, broken);
});

test("a saved model counts only while its provider still offers it", () => {
  assert.equal(isModelAvailable(undefined, models), false);
  assert.equal(isModelAvailable({ provider: "local", modelId: "small" }, models), true);
  assert.equal(isModelAvailable({ provider: "gone", modelId: "small" }, models), false);
});

test("form checks report every failing field in order", () => {
  checkFields({ id: undefined });
  assert.throws(
    () => checkFields({ id: "Needed", name: undefined, url: "Invalid" }),
    (error) => {
      assert.ok(error instanceof FieldErrors);
      assert.equal(error.message, "Needed");
      assert.deepEqual(error.fields, { id: "Needed", url: "Invalid" });
      return true;
    },
  );
});

test("settings validation names the field to correct", () => {
  const profile = { id: "Deep", description: "Long work", model: { provider: "a", modelId: "b" } };
  assert.deepEqual(
    failedFields(() => validateCustomProfiles([profile, { ...profile, id: "", model: null }], t)),
    ["1-id", "1-model"],
  );
  assert.deepEqual(
    failedFields(() => validateCustomProfiles([profile, profile], t)),
    ["1-id"],
  );
  assert.deepEqual(
    parseHeaders(
      [
        { id: 4, name: "x-ok", value: "1" },
        { id: 9, name: "not valid", value: "1" },
      ],
      t,
    ).issues,
    { "header-9": "Enter a valid HTTP header name." },
  );
  assert.deepEqual(
    failedFields(() => modelPatch({ ...modelFields(), id: "m", maxTokens: "-1" })),
    ["maxTokens"],
  );
  assert.deepEqual(
    failedFields(() => mcpConfigFromForm(mcpFormFromConfig(), t)),
    ["command"],
  );
});
