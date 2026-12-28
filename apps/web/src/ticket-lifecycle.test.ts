import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketMutationRequestSchema, validateWithSchema } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import {
  isRevisionConflict,
  TicketMutationAttempts,
  ticketMutationRequest,
} from "./ticket-lifecycle.ts";

test("ticketMutationRequest captures the revision and a valid unique requestId", () => {
  const first = ticketMutationRequest(4);
  const second = ticketMutationRequest(4);
  assert.equal(first.revision, 4);
  assert.equal(validateWithSchema(TicketMutationRequestSchema, first).ok, true);
  assert.notEqual(first.requestId, second.requestId);

  const fixed = ticketMutationRequest(9, "fixed-req:1");
  assert.deepEqual(fixed, { revision: 9, requestId: "fixed-req:1" });
});

test("TicketMutationAttempts reuses IDs only for the same ticket and revision base", () => {
  let next = 0;
  const attempts = new TicketMutationAttempts(() => `req-${++next}`);

  const first = attempts.for("t-1", 3);
  assert.deepEqual(attempts.for("t-1", 3), first);
  assert.deepEqual(attempts.for("t-1", 4), { revision: 4, requestId: "req-2" });
  assert.deepEqual(attempts.for("t-2", 4), { revision: 4, requestId: "req-3" });

  attempts.forget("t-1", 3);
  assert.equal(attempts.for("t-1", 3).requestId, "req-4");
});

test("reopen retry flow survives temporary failure and resets after revision conflict", () => {
  let next = 0;
  const attempts = new TicketMutationAttempts(() => `req-${++next}`);
  const seen: string[] = [];
  let displayedRevision = 2;
  const responses = [
    new TypeError("offline"),
    new EeveeApiError(409, { code: "revision_conflict", message: "changed" }),
    "ok",
  ];

  for (let click = 0; click < 3; click++) {
    const input = attempts.for("t-1", displayedRevision);
    seen.push(`${input.revision}:${input.requestId}`);
    const response = responses[click];
    if (response === "ok") {
      attempts.forget("t-1", input.revision);
      continue;
    }
    if (isRevisionConflict(response)) {
      attempts.forget("t-1", input.revision);
      displayedRevision = 3;
    }
  }

  assert.deepEqual(seen, ["2:req-1", "2:req-1", "3:req-2"]);
});

test("isRevisionConflict only matches revision_conflict API errors", () => {
  assert.equal(
    isRevisionConflict(
      new EeveeApiError(409, { code: "revision_conflict", message: "Ticket t-1 changed" }),
    ),
    true,
  );
  for (const error of [
    new EeveeApiError(409, { code: "ticket_busy", message: "busy" }),
    new EeveeApiError(422, { code: "idempotency_mismatch", message: "mismatch" }),
    new TypeError("network down"),
    new Error("revision_conflict"),
  ]) {
    assert.equal(isRevisionConflict(error), false);
  }
});
