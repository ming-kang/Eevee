import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGuideModule, readGuideModule } from "./generate-genui-guide.ts";

test("the bundled GenUI guide matches its templates and the component catalog", () => {
  const stale = "Run npm run generate:genui-guide.";
  assert.equal(readGuideModule(), buildGuideModule(), stale);
});
