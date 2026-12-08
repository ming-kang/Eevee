import assert from "node:assert/strict";
import { test } from "node:test";
import { envRowsFromRecord, projectEnvFromRows } from "./project-env.ts";

test("converts env rows to a record, skipping blank rows and trimming names", () => {
  const rows = envRowsFromRecord({ API_URL: "https://example.test", TOKEN: "" });
  assert.deepEqual(rows, [
    { id: 0, name: "API_URL", value: "https://example.test" },
    { id: 1, name: "TOKEN", value: "" },
  ]);
  assert.deepEqual(
    projectEnvFromRows([
      ...rows,
      { id: 2, name: "", value: "" },
      { id: 3, name: " MODE ", value: "a b" },
    ]),
    { env: { API_URL: "https://example.test", TOKEN: "", MODE: "a b" } },
  );
  assert.deepEqual(envRowsFromRecord(undefined), []);
});

test("reports the first invalid env row", () => {
  assert.deepEqual(projectEnvFromRows([{ id: 4, name: "", value: "orphan" }]), {
    issue: { rowId: 4, message: "Variable {count} needs a name.", params: { count: 1 } },
  });
  assert.deepEqual(projectEnvFromRows([{ id: 1, name: "1BAD", value: "x" }]), {
    issue: { rowId: 1, message: "Invalid variable name: {name}", params: { name: "1BAD" } },
  });
  assert.deepEqual(
    projectEnvFromRows([
      { id: 0, name: "KEY", value: "a" },
      { id: 1, name: "KEY", value: "b" },
    ]),
    { issue: { rowId: 1, message: "Duplicate variable name: {name}", params: { name: "KEY" } } },
  );
});
