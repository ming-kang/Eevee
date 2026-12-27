import assert from "node:assert/strict";
import { test } from "node:test";
import { nextVersion } from "./release-version.ts";

test("release numbers follow UTC and increment after the highest tag of the day", () => {
  const tags = ["v26.1231.11", "v26.1231.8", "unrelated"];
  assert.equal(nextVersion(new Date("2027-01-01T07:59:00+08:00"), tags), "26.1231.12");
  assert.equal(nextVersion(new Date("2027-01-01T08:00:00+08:00"), tags), "27.0101.1");
});
