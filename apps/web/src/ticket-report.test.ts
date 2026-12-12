import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTicketReports } from "./ticket-report.ts";

test("splits a Worker report into its title, status, body, and edited files", () => {
  const text = [
    "Ticket tk-1 [review] Merge env: overrides:",
    "",
    "Done.",
    "",
    "---",
    "",
    "Still part of the report.",
    "",
    "[Truncated; read the Ticket for the full report.]",
    "",
    "Edited (edit/write): src/env.js, src/config.js (+3 more)",
  ].join("\n");
  assert.deepEqual(parseTicketReports(text), [
    {
      ticketId: "tk-1",
      status: "review",
      title: "Merge env: overrides",
      body: "Done.\n\n---\n\nStill part of the report.",
      edited: ["src/env.js", "src/config.js"],
      moreEdited: 3,
    },
  ]);
});

test("reads inline failure reasons and several reports in one notice", () => {
  const text =
    "Ticket tk-1 [failed] Add tests: model_error (rate limited)\n\n---\n\n" +
    "Ticket tk-2 [stopped]: stopped by the user from the board.";
  assert.deepEqual(
    parseTicketReports(text).map(({ ticketId, status, title, body, edited }) => [
      ticketId,
      status,
      title,
      body,
      edited,
    ]),
    [
      ["tk-1", "failed", "Add tests", "model_error (rate limited)", []],
      ["tk-2", "stopped", undefined, "stopped by the user from the board.", []],
    ],
  );
});

test("leaves notices that are not Ticket reports alone", () => {
  assert.deepEqual(parseTicketReports("Worker a finished:\n\nFirst."), []);
});
