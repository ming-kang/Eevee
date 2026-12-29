import assert from "node:assert/strict";
import test from "node:test";
import { EeveeApiError } from "@eevee/protocol/client";
import { errorDetail } from "./errors.ts";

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
