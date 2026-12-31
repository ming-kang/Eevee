import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const css = readFileSync(join(import.meta.dirname, "board.css"), "utf8");

test("Board row menu stays in row flow without negative inline overhang", () => {
  assert(!/\.bd-menu[^{]*\{[^}]*position\s*:\s*absolute/.test(css));
  assert(!/\.bd-menu[^{]*\{[^}]*inset-inline-end\s*:\s*-/.test(css));
});

test("Board filter bar and search box reference one shared height token", () => {
  assert.match(css, /--bd-bar-h\s*:/);
  assert.match(css, /height\s*:\s*var\(--bd-bar-h\)/);
});
