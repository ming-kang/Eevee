import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelInfo } from "@eevee/protocol";
import { directoryName, isBroadDirectory, resolveProjectTitle } from "./directory-browser-core.ts";
import { checkFields, FieldErrors } from "./form-errors.ts";
import { translate } from "./i18n-core.ts";
import { mcpConfigFromForm, mcpFormFromConfig } from "./mcp/form.ts";
import { validateCustomProfiles } from "./model-profiles-core.ts";
import {
  isModelAvailable,
  onboardingStep,
  readOnboardingDraft,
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

test("setup goes connect, directory, start, and skips connecting when a model is available", () => {
  assert.equal(onboardingStep([]), "connect");
  assert.equal(onboardingStep([], "/work/notes"), "connect");
  assert.equal(onboardingStep(models), "directory");
  assert.equal(onboardingStep(models, "/work/notes"), "start");
});

test("setup resumes from storage and ignores damaged values", () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  assert.equal(readOnboardingDraft(storage), undefined);
  writeOnboardingDraft({ directory: "/work/notes", title: "Notes" }, storage);
  assert.deepEqual(readOnboardingDraft(storage), { directory: "/work/notes", title: "Notes" });
  writeOnboardingDraft(undefined, storage);
  assert.equal(values.size, 0);
  for (const broken of ["{", "null", "[]", '{"directory":" "}', '{"directory":3}'])
    assert.equal(readOnboardingDraft({ getItem: () => broken }), undefined, broken);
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
