import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecordPayload } from "@eevee/protocol";
import { conversationMarkdown, readConversation } from "./conversation-export.ts";
import { translate } from "./i18n-core.ts";

const entry = (id: number, kind: string, role: string, text: string) =>
  ({
    id,
    kind,
    conversationId: 1,
    model: [{ role, content: [{ type: "text", text }], timestamp: Date.UTC(2026, 11, 22) }],
  }) as unknown as EntryRecordPayload;

test("a whole conversation is read page by page and copied as Markdown", async () => {
  const pages = [
    { entries: [entry(1, "pi.user", "user", "Hello")], nextCursor: "next" },
    { entries: [entry(2, "pi.assistant", "assistant", "**Hi**\n\n- one")] },
  ];
  const cursors: (string | undefined)[] = [];
  const items = await readConversation(async ({ cursor }) => {
    cursors.push(cursor);
    return pages[cursors.length - 1] as never;
  });
  assert.deepEqual(cursors, [undefined, "next"]);
  const markdown = conversationMarkdown(items, (key, values) => translate("en", key, values));
  assert.match(
    markdown,
    /^\*\*You\*\* · 2026-12-\d\d \d\d:\d\d\n\nHello\n\n---\n\n\*\*Router\*\* · [^\n]+\n\n\*\*Hi\*\*\n\n- one\n$/,
  );
  assert.equal(
    conversationMarkdown([], (key) => key),
    "",
  );
});
