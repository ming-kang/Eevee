import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { BOARD_SPLIT_REM } from "./board.ts";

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

test("ticket tabs are centered pills and the board uses a two-column split", () => {
  const sheet = readFileSync(new URL("styles/ticket-sheet.css", here), "utf8");
  const board = readFileSync(new URL("styles/board-list.css", here), "utf8");
  const tabs = sheet.slice(
    sheet.indexOf(".ticket-tabs {"),
    sheet.indexOf(".ticket-worker-link svg"),
  );
  assert.match(tabs, /margin: 0 auto/);
  assert.match(tabs, /border-radius: 9999px/);
  assert.match(tabs, /\[aria-selected="true"\][^{]*\{[^}]*background:/);
  assert.doesNotMatch(sheet, /\.board-detail\[data-panel\]/);
  assert.ok(board.includes(`@container board-split (min-width: ${BOARD_SPLIT_REM}rem)`));
  assert.match(board, /clamp\(13rem, 24%, 17rem\) minmax\(0, 1fr\)/);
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
