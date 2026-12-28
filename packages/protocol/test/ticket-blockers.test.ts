import assert from "node:assert/strict";
import { test } from "node:test";
import { CodedError } from "../src/errors.ts";
import { WorkerId } from "../src/ids.ts";
import type { TicketBlocker } from "../src/index.ts";
import {
  ApiErrorSchema,
  ApiProblemSchema,
  parseWithSchema,
  TicketBlockerReasonSchema,
  TicketBlockerSchema,
} from "../src/index.ts";

const blockers: TicketBlocker[] = [
  {
    workerId: WorkerId.from(1),
    title: "Runner",
    reasons: ["running", "queued_work"],
  },
  {
    workerId: WorkerId.from(2),
    title: "Builder",
    reasons: ["background_tasks", "undelivered_result", "unread_guidance"],
  },
];

test("TicketBlocker schemas validate workerId, title and non-empty reason codes", () => {
  for (const blocker of blockers) {
    parseWithSchema(TicketBlockerSchema, blocker);
  }
  parseWithSchema(TicketBlockerReasonSchema, "cleaning_up");
  for (const bad of [
    { ...blockers[0], reasons: [] },
    { ...blockers[0], reasons: ["running", "undelivered result"] },
    { ...blockers[0], workerId: "w-0" },
    { ...blockers[0], title: "" },
  ]) {
    assert.throws(() => parseWithSchema(TicketBlockerSchema, bad));
  }
});

test("CodedError toProblem/toApiError carry blockers validated by ApiErrorSchema", () => {
  const error = new CodedError("ticket_busy", "Cannot close Ticket t-1", { blockers });
  const apiError = parseWithSchema(ApiErrorSchema, error.toApiError());
  assert.deepEqual(apiError.blockers, blockers);
  assert.deepEqual(error.toProblem().blockers, blockers);

  const without = new CodedError("ticket_busy", "Ticket closed").toApiError();
  parseWithSchema(ApiErrorSchema, without);
  assert.equal(without.blockers, undefined);

  assert.throws(() =>
    parseWithSchema(ApiProblemSchema, {
      code: "ticket_busy",
      message: "x",
      blockers: [{ bad: 1 }],
    }),
  );
});
