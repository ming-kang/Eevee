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
