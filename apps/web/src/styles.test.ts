import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const here = new URL("./", import.meta.url);
const sources = ["", "styles/"].flatMap((folder) =>
  readdirSync(new URL(folder, here))
    .filter((name) => /\.(css|tsx)$/.test(name) && name !== "fonts.css")
    .map((name) => ({
      name: folder + name,
      text: readFileSync(new URL(folder + name, here), "utf8"),
    })),
);

const matches = (pattern: RegExp) =>
  sources.flatMap(({ name, text }) =>
    Array.from(text.matchAll(pattern), ([match]) => `${name}: ${match}`),
  );

test("text sizes scale with the browser's font size setting", () => {
  assert.deepEqual(matches(/text-\[[\d.]+px\]|font-size(?:-override)?:\s*[\d.]+px/g), []);
});

test("media queries only use features browsers know", () => {
  const known =
    /^\(\s*(?:(?:min|max)-(?:width|height|resolution)|hover|pointer|prefers-[\w-]+|forced-colors)\s*:/;
  const unknown = matches(/@media[^{]*/g).filter((rule) =>
    (rule.match(/\([^()]*\)/g) ?? []).some((feature) => !known.test(feature)),
  );
  assert.deepEqual(unknown, []);
});

test("signs of ongoing work keep moving gently when motion is reduced", () => {
  const css = sources.filter(({ name }) => name.endsWith(".css"));
  const gentle = css.find(({ name }) => name.endsWith("accommodations.css"))?.text ?? "";
  const kept = gentle.slice(gentle.indexOf(".animate-spin,"), gentle.indexOf("2.4s"));
  const working = css.flatMap(({ text }) =>
    Array.from(
      text.matchAll(/([^{};]+)\{[^{}]*animation:\s*ev-(?:spin|dot|typing)\b[^{}]*infinite/g),
      ([, selector = ""]) => selector.replace(/\s+/g, " ").trim(),
    ),
  );
  assert.ok(working.length > 4);
  assert.deepEqual(
    working.filter((selector) => !kept.includes(selector)),
    [],
  );
});

test("work records scale with the reader instead of staying at a fixed UI size", () => {
  const tokens = readFileSync(new URL("styles/tokens.css", here), "utf8");
  const transcript = readFileSync(new URL("styles/transcript.css", here), "utf8");
  for (const level of ["detail", "meta"]) {
    assert.match(tokens, new RegExp(`--ev-reading-${level}: [^;]*var\\(--ev-reading-size\\)`));
    assert.ok(transcript.includes(`var(--ev-reading-${level})`));
  }
});

test("every scroll container gets quiet scrollbars instead of native or always-on thumbs", () => {
  const workbench = readFileSync(new URL("styles/workbench.css", here), "utf8");
  assert.match(workbench, /\*\s*\{\s*scrollbar-width: thin/);
  assert.match(workbench, /::-webkit-scrollbar-button\s*\{[^}]*display:\s*none/);
  assert.match(workbench, /\*:hover::-webkit-scrollbar-thumb\s*\{[^}]*var\(--ev-scrollbar\)/);
  for (const name of ["transcript.css", "history-tree.css", "task-reader.css"]) {
    const css = readFileSync(new URL(`styles/${name}`, here), "utf8");
    assert.doesNotMatch(css, /::-webkit-scrollbar/, name);
  }
  const history = readFileSync(new URL("styles/history-tree.css", here), "utf8");
  assert.doesNotMatch(
    /\.history-modes\s*\{[^}]*overflow-x-auto/.exec(history)?.[0] ?? "",
    /overflow/,
  );
});

test("document tabs show the close affordance without hover or selection", () => {
  const css = readFileSync(new URL("style.css", here), "utf8");
  const close = /\.document-tab-close\s*\{([^}]+)\}/.exec(css)?.[1];
  assert.ok(close);
  assert.doesNotMatch(close, /opacity-0|invisible|hidden/);
});

test("empty checkboxes, radio buttons and switches stand out from every theme", () => {
  const tokens = readFileSync(new URL("styles/tokens.css", here), "utf8");
  const lightness = (block: string, name: string) =>
    Number(new RegExp(`--ev-${name}: oklch\\(([\\d.]+)%`).exec(block)?.[1]) / 100;
  const themes = tokens
    .split("}")
    .filter((block) => ["canvas", "surface", "fg"].every((name) => lightness(block, name) > 0));
  assert.equal(themes.length, 8);
  for (const theme of themes) {
    const border = ((lightness(theme, "fg") + lightness(theme, "canvas")) / 2) ** 3;
    const surface = lightness(theme, "surface") ** 3;
    const [light, dark] = border > surface ? [border, surface] : [surface, border];
    assert.ok((light + 0.05) / (dark + 0.05) >= 3, theme.slice(0, 60));
  }
});
