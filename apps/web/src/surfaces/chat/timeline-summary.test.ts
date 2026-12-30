import assert from "node:assert/strict";
import test from "node:test";
import {
  asConversationView,
  GENUI_CHECK_ENTRY_KIND,
  liveStateOf,
  PUBLIC_SUMMARY_MARKER,
} from "@eevee/protocol";
import { projectHistory, timeline } from "./timeline.ts";

test("only confirmed Responses summary blocks enter live and settled public thoughts", () => {
  const confirmed = { type: "thinking", thinking: "Checking", [PUBLIC_SUMMARY_MARKER]: true };
  const message = {
    role: "assistant" as const,
    timestamp: 123,
    content: [
      { type: "thinking", thinking: "unclassified", thinkingSignature: "opaque" },
      confirmed,
      { ...confirmed, thinking: "hidden", redacted: true },
      { ...confirmed, thinking: "invalid", [PUBLIC_SUMMARY_MARKER]: "true" },
    ],
  };
  const view = asConversationView({
    conversation: { id: 1 },
    entries: [{ id: 1, conversationId: 1, kind: "pi.assistant", model: [message] }],
    docs: { "pi.live": { generation: { attempt: 1, message } } },
  });
  const [entry] = view.entries;
  assert.ok(entry);
  const live = timeline(projectHistory([]), liveStateOf(view));
  const history = projectHistory([{ kind: "entry", entry }]);
  for (const rows of [live, history.rows]) {
    const row = rows.find((row) => row.kind === "process");
    const thought = row?.steps.find((step) => step.kind === "thinking");
    assert.equal(thought?.publicSummary, "Checking");
  }
});

test("GenUI check notices are marked internal without dropping Worker notices", () => {
  const view = asConversationView({
    conversation: { id: 1 },
    docs: {},
    entries: [GENUI_CHECK_ENTRY_KIND, "eevee.notice"].map((kind, index) => ({
      id: index + 1,
      conversationId: 1,
      kind,
      model: [{ role: "user", content: "notice" }],
    })),
  });
  const { rows } = projectHistory(view.entries.map((entry) => ({ kind: "entry", entry })));
  assert.deepEqual(
    rows.filter((row) => row.kind === "notice").map((row) => row.internal),
    [true, false],
  );
});
