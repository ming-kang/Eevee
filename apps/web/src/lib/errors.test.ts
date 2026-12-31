import assert from "node:assert/strict";
import test from "node:test";
import { EeveeApiError } from "@eevee/protocol/client";
import { errorDetail, projectFilesPresentPath } from "./errors.ts";

test("preserve the specific reason of a problem and never duplicate the actual API detail", () => {
  const issue = { text: "Conflict", detail: "revision changed" };
  assert.equal(errorDetail({ problem: issue }), "Conflict: revision changed");
  assert.equal(
    errorDetail(
      new EeveeApiError(409, { code: "http_error", message: "Conflict", detail: issue.detail }),
    ),
    "Conflict: revision changed",
  );
  assert.equal(
    errorDetail({ title: "Oops", detail: "file unavailable" }),
    "Oops: file unavailable",
  );
});

test("project deletion with project files extracts the reported path only for that code", () => {
  assert.equal(
    projectFilesPresentPath(
      new EeveeApiError(409, {
        code: "project_files_present",
        message: "Move files out first",
        params: { path: "/data/projects/p/work" },
      }),
    ),
    "/data/projects/p/work",
  );
  assert.equal(
    projectFilesPresentPath(
      new EeveeApiError(422, {
        code: "workspace_missing",
        message: "Missing",
        params: { path: "/repo" },
      }),
    ),
    undefined,
  );
  assert.equal(projectFilesPresentPath(new Error("offline")), undefined);
  assert.equal(projectFilesPresentPath(undefined), undefined);
});
