import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("Web styles do not use offset inset shadows as side indicators", () => {
  const root = join(import.meta.dirname, "..");
  const sideIndicator = /box-shadow\s*:\s*inset\s+-?[1-9]\d*px\s+0(?:px)?\s*(?=[a-z#;}])/i;
  for (const path of globSync("**/*.css", { cwd: root })) {
    assert.doesNotMatch(readFileSync(join(root, path), "utf8"), sideIndicator, path);
  }
});
