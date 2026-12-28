import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { TicketId } from "@eevee/protocol";
import { ticketAnchor } from "./board.ts";
import { quoteAnchorLabel } from "./quote.ts";
import { resolveSource } from "./source-resolver.ts";
import {
  locateTicketQuote,
  TICKET_CONTEXT_CHARS,
  ticketQuoteContext,
  ticketQuoteFocus,
} from "./ticket-quote.ts";

const id = TicketId.from(11);

test("selection source pins revision, context and original title while plain ticket mentions stay unfocused", () => {
  const context = { before: "开头", after: "结尾" };
  const anchor = {
    ...ticketAnchor({ id, content: "# 原始标题\n\n正文", revision: 4 }),
    context,
  };
  assert.deepEqual(anchor, {
    kind: "ticket",
    ticketId: id,
    title: "原始标题",
    revision: 4,
    context,
  });
  assert.deepEqual(ticketQuoteFocus(anchor, "选中的正文"), {
    excerpt: "选中的正文",
    context,
    revision: 4,
  });
  assert.equal(
    ticketQuoteFocus(ticketAnchor({ id, title: "原始标题", revision: 4 }), "原始标题"),
    undefined,
  );
  assert.equal(
    ticketQuoteFocus({ kind: "ticket", ticketId: id, title: "原始标题" }, "普通提及"),
    undefined,
  );
  assert.equal(
    ticketQuoteFocus({ kind: "ticket", ticketId: id, title: "原始标题", context }, "缺修订的提及"),
    undefined,
  );
  assert.equal(ticketQuoteFocus(anchor, "  "), undefined);
});

test("unique verification highlights only an exact context-verified passage and never guesses", () => {
  const haystack = "Alpha beta gamma. Alpha beta delta. 中文 段落 结束。";
  const second = locateTicketQuote(haystack, {
    excerpt: "beta",
    context: { before: "gamma. Alpha ", after: " delta" },
  });
  const expectedFrom = haystack.lastIndexOf("beta");
  assert.deepEqual(second, { from: expectedFrom, to: expectedFrom + 4 });
  assert.equal(haystack.slice(second?.from, second?.to), "beta");
  assert.deepEqual(
    locateTicketQuote(haystack, {
      excerpt: "beta",
      context: { before: "gamma. Alpha ", after: " delta" },
    }),
    second,
  );

  assert.equal(
    locateTicketQuote("a foo b. a foo b.", {
      excerpt: "foo",
      context: { before: "a ", after: " b" },
    }),
    undefined,
    "context shared by two occurrences is ambiguous",
  );
  assert.equal(
    locateTicketQuote("x foo one. y foo two.", {
      excerpt: "foo",
      context: { before: "z", after: " one" },
    }),
    undefined,
    "partial context match is never guessed",
  );
  assert.deepEqual(
    locateTicketQuote("bold ** marker", {
      excerpt: "bold\n**",
      context: { before: "", after: " marker" },
    }),
    { from: 0, to: 7 },
  );
  assert.equal(
    locateTicketQuote("Alpha beta gamma", {
      excerpt: "beta",
      context: { before: "unrelated", after: " gamma" },
    }),
    undefined,
    "explicit boundary context cannot match mid-document",
  );
  assert.deepEqual(
    locateTicketQuote("Alpha beta gamma", {
      excerpt: "beta",
      context: { before: "Alpha ", after: " gamma" },
    }),
    { from: 6, to: 10 },
  );
  assert.equal(
    locateTicketQuote(haystack, {
      excerpt: "已删除的原句",
      context: { before: "中文 ", after: " 段落" },
    }),
    undefined,
  );
});

test("word spaces are preserved instead of merging ab c with a bc", () => {
  assert.equal(
    locateTicketQuote("See ab c here", {
      excerpt: "a bc",
      context: { before: "See ", after: " here" },
    }),
    undefined,
  );
  assert.equal(
    locateTicketQuote("See a bc here", {
      excerpt: "ab c",
      context: { before: "See ", after: " here" },
    }),
    undefined,
  );
  assert.deepEqual(
    locateTicketQuote("See ab   c\nnext", {
      excerpt: "ab\n c",
      context: { before: "See ", after: " next" },
    }),
    { from: 4, to: 8 },
  );
});

test("captured context round-trips across line breaks and slices emoji by code points", () => {
  const beforeRaw = "para one\r\n\r\n";
  const afterRaw = "\n\npara two";
  const context = ticketQuoteContext(beforeRaw, afterRaw);
  assert.deepEqual(context, { before: "para one ", after: " para two" });
  assert.deepEqual(
    locateTicketQuote("para one   shared  para two", {
      excerpt: "shared",
      context,
    }),
    { from: 9, to: 15 },
  );

  const emojiBefore = "🙂😀".repeat(30);
  const emojiAfter = "🚀🎉".repeat(30);
  const limited = ticketQuoteContext(emojiBefore, emojiAfter);
  assert.equal(Array.from(limited.before).length, TICKET_CONTEXT_CHARS);
  assert.equal(Array.from(limited.after).length, TICKET_CONTEXT_CHARS);
  assert.equal(limited.before, emojiBefore.slice(-TICKET_CONTEXT_CHARS * 2));
  assert.equal(limited.after, emojiAfter.slice(0, TICKET_CONTEXT_CHARS * 2));
  for (const text of [limited.before, limited.after]) {
    assert.doesNotMatch(
      text,
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
    );
  }
});

test("resolveSource carries passage focus only for real selections and keeps ticket identity strict", async () => {
  const context = { before: "前", after: "后" };
  const anchor = { kind: "ticket" as const, ticketId: id, title: "原标题", revision: 5, context };
  const resolved = await resolveSource(anchor, {
    workspaces: [],
    tickets: [{ id }],
    resolveWorker: async () => assert.fail(),
    resolveFile: async () => assert.fail(),
    excerpt: "选段原文",
  });
  assert.deepEqual(resolved, {
    kind: "board",
    selection: { id, quote: { excerpt: "选段原文", context, revision: 5 } },
  });

  for (const mention of [
    { kind: "ticket" as const, ticketId: id, title: "原标题", revision: 5 },
    { kind: "ticket" as const, ticketId: id, title: "原标题" },
  ]) {
    const plain = await resolveSource(mention, {
      workspaces: [],
      tickets: [{ id }],
      resolveWorker: async () => assert.fail(),
      resolveFile: async () => assert.fail(),
      excerpt: "普通工单提及",
    });
    assert.deepEqual(plain, { kind: "board", selection: { id } });
  }

  const gone = await resolveSource(anchor, {
    workspaces: [],
    tickets: [],
    resolveTicket: async () => undefined,
    resolveWorker: async () => assert.fail(),
    resolveFile: async () => assert.fail(),
    excerpt: "选段原文",
  });
  assert.deepEqual(gone, { kind: "unavailable" });
  assert.equal(quoteAnchorLabel(anchor), `${id} · 原标题`);
});

test("history keeps the recorded quote without version labels and fallback stays outside match scope", () => {
  const annotations = readFileSync(new URL("./annotations.tsx", import.meta.url), "utf8");
  assert.match(annotations, /open\(anchor, item\.excerpt\)/);
  assert.doesNotMatch(annotations, /Revision \{revision\}|Ticket revised|ticketQuoteRevised/);

  const detail = readFileSync(new URL("./board-detail.tsx", import.meta.url), "utf8");
  assert.match(detail, /context: ticketSelectionContext\(range, root\)/);
  assert.match(detail, /useTicketQuoteHighlight\(/);
  assert.doesNotMatch(detail, /findTicketQuoteRange/);
  assert.match(detail, /t\("Original text when quoted"\)/);
  assert.match(detail, /t\("View current ticket"\)/);
  assert.ok(
    detail.indexOf("data-quote-missed") < detail.indexOf('className="ticket-body-markdown"'),
  );

  const hook = readFileSync(new URL("./ticket-quote.ts", import.meta.url), "utf8");
  assert.match(hook, /\}, \[scope, focus, body\]\);/);
  assert.match(hook, /apply\(true\)/);
  assert.match(hook, /if \(range && scroll\)/);
});
