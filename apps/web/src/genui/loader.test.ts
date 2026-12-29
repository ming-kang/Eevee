import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const web = fileURLToPath(new URL("..", import.meta.url));
const language = fileURLToPath(new URL("../../../../packages/genui/src", import.meta.url));

const LOADED_WITH_A_BLOCK = new Set([
  "calendar-data.ts",
  "chart-data.ts",
  "chart.tsx",
  "diff.tsx",
  "table-data.ts",
  "runtime.ts",
  "surface.tsx",
  "svg.tsx",
  "tickets.ts",
  "to-react.tsx",
]);
const LIGHT = ["fence.ts", "parts.ts", "units.ts"];

test("the page starts without the block language: only its light modules are imported up front", () => {
  const light = LIGHT.map((file) => readFileSync(`${language}/${file}`, "utf8"));
  for (const code of light)
    for (const [, from] of code.matchAll(/^import (?!type )[^;]*? from "([^"]+)";/gm))
      assert.ok(from === "marked" || from === "./fence.ts", from);

  let imported = 0;
  for (const file of readdirSync(web, { recursive: true, encoding: "utf8" })) {
    const name = file.split(/[\\/]/).at(-1) ?? "";
    if (!/\.tsx?$/.test(name) || name.includes(".test.") || LOADED_WITH_A_BLOCK.has(name)) continue;
    const code = readFileSync(`${web}/${file}`, "utf8");
    for (const [, names = ""] of code.matchAll(/import \{([^}]*)\} from "@eevee\/genui";/g))
      for (const value of names.split(",").map((part) => part.trim())) {
        if (!value || value.startsWith("type ")) continue;
        imported += 1;
        const declared = new RegExp(`^export (?:const|function) ${value}\\b`, "m");
        assert.ok(
          light.some((source) => declared.test(source)),
          `${file} loads the whole language for ${value}`,
        );
      }
  }
  assert.ok(imported > 0);
});
