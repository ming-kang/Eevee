import assert from "node:assert/strict";
import { test } from "node:test";
import { ProjectId } from "@eevee/protocol";
import { usageIds } from "./usage.ts";

const current = ProjectId.parse("p-43e621ad-b688-4ab6-b241-d6ef3624a39e");
const other = ProjectId.parse("p-53e621ad-b688-4ab6-b241-d6ef3624a39e");

test("missing, invalid or unavailable usage scopes never read unrelated projects", () => {
  const available = [{ id: other }];
  for (const scope of [current, undefined, "", "unknown"]) {
    assert.deepEqual(usageIds(available, scope), []);
  }
});

test("only an explicit all scope collects usage from multiple projects", () => {
  const available = [{ id: current }, { id: other }];
  assert.deepEqual(usageIds(available, current), [current]);
  assert.deepEqual(usageIds(available, other), [other]);
  assert.deepEqual(usageIds(available, "all"), [current, other]);
});
