import assert from "node:assert/strict";
import { test } from "node:test";
import { compactInvocation, filterSlashCommands, slashQuery } from "./composer-slash.ts";

test("opens suggestions only for a command token and ranks exact names before skill names and descriptions", () => {
  const commands = [
    { token: "/compact", description: "Summarize current review" },
    { token: "/skill:review", description: "Inspect a change" },
    { token: "/review-notes", description: "Generate notes" },
    { token: "/review", description: "Start a review" },
  ];
  assert.equal(slashQuery("/", 1), "");
  assert.equal(slashQuery("/skill:rev", 10), "skill:rev");
  assert.equal(slashQuery("Use /rev", 8), undefined);
  assert.equal(slashQuery("/review args", 12), undefined);
  assert.deepEqual(
    filterSlashCommands(commands, "REVIEW").map(({ token }) => token),
    ["/review", "/review-notes", "/skill:review", "/compact"],
  );
  assert.deepEqual(filterSlashCommands(commands, "skill:"), [commands[1]]);
  assert.deepEqual(compactInvocation(" /compact preserve goals "), {
    instructions: "preserve goals",
  });
  assert.deepEqual(compactInvocation("/compact"), {});
  assert.equal(compactInvocation("/compact-more"), undefined);
});
