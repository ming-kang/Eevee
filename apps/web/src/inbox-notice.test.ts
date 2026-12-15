import assert from "node:assert/strict";
import { test } from "node:test";
import type { InboxItem } from "@eevee/protocol";
import { inboxNoticeOf, parseInboxNotice, resolvedNotice } from "./inbox-notice.ts";

const detail = "first line\n  second <line> & details\nthird line";

function failure(status: "answered" | "dismissed"): InboxItem {
  return {
    id: "inb-7",
    kind: "failure",
    status,
    payload: {
      kind: "failure",
      message: "Build failed",
      detail,
      ...(status === "answered" ? { response: "Acknowledged" } : {}),
    },
    createdAt: 100,
    updatedAt: 200,
  };
}

test("acknowledged failures preserve their verbatim detail", () => {
  assert.deepEqual(resolvedNotice(failure("answered")), {
    status: "answered",
    kind: "failure",
    subject: "Build failed",
    response: "Acknowledged",
    detail,
  });
});

test("dismissed failures preserve their verbatim detail", () => {
  assert.deepEqual(resolvedNotice(failure("dismissed")), {
    status: "dismissed",
    kind: "failure",
    subject: "Build failed",
    detail,
  });
});

test("non-failure and legacy notice shapes remain unchanged", () => {
  const review: InboxItem = {
    id: "inb-8",
    kind: "review",
    status: "answered",
    payload: { kind: "review", summary: "Ready to ship", response: "Approved" },
    createdAt: 100,
    updatedAt: 200,
  };
  assert.deepEqual(resolvedNotice(review), {
    status: "answered",
    kind: "review",
    subject: "Ready to ship",
    response: "Approved",
  });
  const legacy = {
    status: "answered",
    kind: "failure",
    subject: "Build failed",
    response: "Acknowledged",
  };
  assert.deepEqual(
    parseInboxNotice(
      "User responded to failure inbox item inb-7:\nFailure: Build failed\nResponse: Acknowledged",
    ),
    legacy,
  );
  assert.deepEqual(
    inboxNoticeOf({
      type: "inbox_answered",
      kind: "failure",
      subject: "Build failed",
      response: "Acknowledged",
    }),
    legacy,
  );
});
