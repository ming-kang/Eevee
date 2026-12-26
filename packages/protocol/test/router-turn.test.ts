import assert from "node:assert/strict";
import { test } from "node:test";
import { GENUI_CHECK_ENTRY_KIND, isFramingEntry } from "../src/router-turn.ts";
import { REPLY_RECOVERY_ENTRY_KIND } from "../src/schemas/conversation-docs.ts";

test("only Eevee's GenUI and reply-recovery notes frame user prompts", () => {
  assert.equal(isFramingEntry({ kind: GENUI_CHECK_ENTRY_KIND }), true);
  assert.equal(isFramingEntry({ kind: REPLY_RECOVERY_ENTRY_KIND }), true);
  assert.equal(isFramingEntry({ kind: "pi.user" }), false);
  assert.equal(isFramingEntry({ kind: "eevee.notice" }), false);
  assert.equal(isFramingEntry({ kind: "eevee.router-retry" }), false);
});
