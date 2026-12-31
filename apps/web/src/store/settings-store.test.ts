import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

type FakeRoot = {
  dataset: Record<string, string>;
  lang: string;
  style: {
    values: Record<string, string>;
    setProperty: (key: string, value: string) => void;
    removeProperty: (key: string) => void;
  };
};

function fakeRoot(): FakeRoot {
  const values: Record<string, string> = {};
  return {
    dataset: {},
    lang: "",
    style: {
      values,
      setProperty: (key, value) => {
        values[key] = value;
      },
      removeProperty: (key) => {
        delete values[key];
      },
    },
  };
}

function fakeMedia(initialDark: boolean) {
  const listeners = new Set<() => void>();
  return {
    matches: initialDark,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    set(dark: boolean) {
      this.matches = dark;
      for (const listener of listeners) listener();
    },
  };
}

function setup(initial: Record<string, string>, systemDark: boolean) {
  const values = new Map(Object.entries(initial));
  const writes: [string, string][] = [];
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push([key, String(value)]);
      values.set(key, String(value));
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const media = fakeMedia(systemDark);
  const document = { documentElement: fakeRoot() };
  const windowListeners = new Map<string, Set<(event: unknown) => void>>();
  const window = {
    localStorage,
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (!windowListeners.has(type)) windowListeners.set(type, new Set());
      windowListeners.get(type)?.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      windowListeners.get(type)?.delete(listener);
    },
  };
  Object.assign(globalThis, { window, document, matchMedia: () => media });
  return {
    localStorage,
    media,
    document,
    writes,
    dispatchStorage: (key: string | null) => {
      for (const listener of windowListeners.get("storage") ?? []) listener({ key });
    },
  };
}

const indexHtml = readFileSync(join(import.meta.dirname, "../../index.html"), "utf8");
const inlineInit =
  indexHtml.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1] ??
  (() => {
    throw new Error("index.html theme init script missing");
  })();

function runInlineInit(env: ReturnType<typeof setup>) {
  const root = fakeRoot();
  const doc = { documentElement: root };
  const fn = new Function("localStorage", "matchMedia", "document", inlineInit);
  fn(env.localStorage, () => env.media, doc);
  return root.dataset;
}

let seq = 0;
async function loadStore(initial: Record<string, string>, systemDark: boolean) {
  const env = setup(initial, systemDark);
  const mod = await import(`./settings-store.ts?fresh=${++seq}`);
  return { ...env, mod };
}

test("theme presets are limited to paper and graphite", async () => {
  const { THEME_PRESETS } = await import("./settings-store.ts");
  assert.deepEqual([...THEME_PRESETS], ["paper", "graphite"]);
});

test("first render inline init and store agree across stored and system values", async () => {
  const storedThemes: (string | null)[] = [null, "light", "dark", "bogus"];
  const storedPresets: (string | null)[] = [null, "paper", "graphite", "slate", "lagoon"];
  for (const theme of storedThemes) {
    for (const preset of storedPresets) {
      for (const systemDark of [false, true]) {
        const initial: Record<string, string> = {};
        if (theme !== null) initial["eevee-theme"] = theme;
        if (preset !== null) initial["eevee-theme-preset"] = preset;
        const env = setup(initial, systemDark);
        const fromInline = runInlineInit(env);
        const loaded = await loadStore(initial, systemDark);
        assert.equal(
          loaded.document.documentElement.dataset.theme,
          fromInline.theme,
          `${JSON.stringify(initial)} systemDark=${systemDark}`,
        );
        assert.equal(
          loaded.document.documentElement.dataset.themePreset,
          fromInline.themePreset,
          `${JSON.stringify(initial)} systemDark=${systemDark}`,
        );
        assert.deepEqual(loaded.writes, [], "initial load must not write/migrate stored values");
      }
    }
  }
});

test("removed presets fall back to paper without keeping legacy names on the root", async () => {
  for (const legacy of ["slate", "lagoon"]) {
    const { document, mod } = await loadStore(
      { "eevee-theme-preset": legacy, "eevee-theme": "dark" },
      false,
    );
    assert.deepEqual(document.documentElement.dataset, { theme: "dark", themePreset: "paper" });
    mod.themeActions.setPreset("graphite");
    assert.equal(document.documentElement.dataset.themePreset, "graphite");
  }
});

test("inline init still resolves dark scheme when localStorage throws", async () => {
  const root = fakeRoot();
  const throwingStorage = {
    getItem() {
      throw new Error("denied");
    },
  };
  const fn = new Function("localStorage", "matchMedia", "document", inlineInit);
  fn(throwingStorage, () => ({ matches: true }), { documentElement: root });
  assert.deepEqual(root.dataset, { theme: "dark", themePreset: "paper" });
});

test("preference and preset changes persist and system mode follows media changes", async () => {
  const { document, localStorage, media, mod } = await loadStore({}, false);
  assert.equal(document.documentElement.dataset.theme, "light");
  mod.themeActions.setPreference("dark");
  assert.equal(localStorage.getItem("eevee-theme"), "dark");
  assert.equal(document.documentElement.dataset.theme, "dark");

  media.set(false);
  mod.themeActions.setPreference("system");
  assert.equal(document.documentElement.dataset.theme, "light");
  media.set(true);
  mod.themeActions.setPreference("system");
  assert.equal(document.documentElement.dataset.theme, "dark");

  mod.themeActions.setPreference("light");
  media.set(false);
  media.set(true);
  assert.equal(document.documentElement.dataset.theme, "light");

  mod.themeActions.setPreset("graphite");
  assert.equal(localStorage.getItem("eevee-theme-preset"), "graphite");
  assert.equal(document.documentElement.dataset.themePreset, "graphite");
  mod.themeActions.setFontSize(18);
  assert.equal(document.documentElement.style.values["--reading-size"], "18px");
});
