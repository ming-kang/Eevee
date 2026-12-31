import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateTokens, parseEeveeRef, type TicketId } from "@eevee/protocol";
import { formatTicketBrief } from "../src/agent-input.ts";
import { parseOpenRef } from "../src/extensions/open.ts";
import { parseTicketPath, ticketPageLines } from "../src/ticket-page.ts";

test("short Ticket brief stays verbatim and escapes title attributes", () => {
  const content = '# A "quoted" <title> & more\n\nBody - [ ] item\n';
  assert.equal(
    formatTicketBrief({ id: "t-3" as TicketId, content }),
    `<ticket id="t-3" title="A &quot;quoted&quot; &lt;title&gt; &amp; more">\n${content.trim()}\n</ticket>`,
  );
});

test("long Ticket brief includes lead, outline outside fences, omitted range and pinned continuation", () => {
  const content = [
    "# Spec",
    "",
    "Core decision: keep storage local.",
    "",
    ...Array.from({ length: 40 }, (_, i) => `## Part ${i + 1}\n\n${"body ".repeat(120)}`),
    "```sh",
    "# not-a-heading",
    "```",
    `Huge line: ${"猫🚀".repeat(20_000)}`,
    "TAIL-DECISION-DO-NOT-DUMP",
  ].join("\n");
  const brief = formatTicketBrief({ id: "t-9" as TicketId, content, revision: 12 });
  assert.ok(estimateTokens(brief) <= 4096);
  assert.ok(brief.startsWith('<ticket id="t-9" title="Spec">'));
  assert.ok(brief.includes("Core decision: keep storage local."));
  assert.match(brief, /L\d+ ## Part 1\b/);
  const outline = brief.slice(brief.indexOf("Outline:"));
  assert.ok(!outline.includes("not-a-heading"));
  assert.match(brief, /Lines \d+-\d+ of \d+ are omitted from this brief/);
  assert.match(brief, /First incomplete line: eevee:t-9\?revision=12&offset=\d+/);
  assert.ok(!brief.includes("TAIL-DECISION-DO-NOT-DUMP"));
});

const TRAILER = /\n\[Continue Ticket: open\(\{ ref: "([^"]+)" \}\)\]$/;

function pageParts(page: ReturnType<typeof ticketPageLines>) {
  const displayed = page.output[0]?.text ?? "";
  const match = TRAILER.exec(displayed);
  const { text: body, truncated, next } = page.structuredOutput;
  assert.equal(truncated, !!match);
  assert.equal(next?.ref, match?.[1]);
  assert.equal(body, displayed.slice(0, match?.index));
  return { body, nextHref: next?.ref };
}

test("ticketPageLines caps omitted-limit pages at 2000 lines and keeps trailer within output limits", () => {
  const lines = Array.from({ length: 2105 }, (_, i) => `r${i + 1}`);
  const text = lines.join("\n");
  const first = ticketPageLines(text, { basePath: "eevee:t-1", revision: 4 });
  const parts = pageParts(first);
  assert.ok(parts.nextHref, "expected continuation trailer in Direct/Code Mode result");
  assert.ok(parts.body.split("\n").length <= 2000);
  assert.ok(Buffer.byteLength(first.output[0]?.text ?? "", "utf8") <= 50 * 1024);
  const parsedNext = parseTicketPath(parts.nextHref ?? "").query;
  assert.equal(parsedNext.offset, parts.body.split("\n").length + 1);
  assert.equal(parts.body.split("\n")[0], "r1");
  assert.equal(parts.body.split("\n").at(-1), `r${parsedNext.offset - 1}`);
});

test("ticketPageLines pages lines exactly and parses continuation hrefs from output", () => {
  const lines = Array.from({ length: 1500 }, (_, i) => `row ${i + 1} ${"a".repeat(60)}`);
  const text = lines.join("\n");
  const first = ticketPageLines(text, { basePath: "eevee:t-1", revision: 3 });
  const firstParts = pageParts(first);
  assert.ok(text.startsWith(firstParts.body));
  assert.ok(Buffer.byteLength(firstParts.body, "utf8") > 40_000);
  const shortFull = ticketPageLines("alpha\nbeta", { basePath: "eevee:t-1", revision: 3 });
  assert.equal(shortFull.structuredOutput.text, "alpha\nbeta");
  assert.equal(shortFull.output[0]?.text, "alpha\nbeta");
  assert.equal(pageParts(shortFull).nextHref, undefined);

  let href = "eevee:t-1?revision=3&offset=1";
  const collected: string[] = [];
  for (let guard = 0; guard < 100 && href; guard++) {
    const parsed = parseTicketPath(href);
    assert.equal(parsed.query.revision, 3);
    const page = ticketPageLines(text, {
      basePath: parsed.basePath,
      revision: parsed.query.revision,
      offset: parsed.query.offset,
      charOffset: parsed.query.charOffset,
    });
    const parts = pageParts(page);
    collected.push(...parts.body.split("\n"));
    href = parts.nextHref ?? "";
  }
  assert.deepEqual(collected, lines);
});

test("ticketPageLines resumes a long single line by charOffset without splitting characters", () => {
  const longLine = `HEAD-${"甲🚀a".repeat(30_000)}-TAIL`;
  const text = ["top", longLine, "bottom"].join("\n");
  let offset = 2;
  let charOffset: number | undefined;
  let joined = "";
  for (let guard = 0; guard < 20; guard++) {
    const page = ticketPageLines(text, {
      basePath: "eevee:t-1",
      revision: 5,
      offset,
      ...(charOffset !== undefined && { charOffset }),
    });
    const parts = pageParts(page);
    assert.ok(parts.body.isWellFormed());
    assert.ok(Buffer.byteLength(page.output[0]?.text ?? "", "utf8") <= 50 * 1024);
    assert.ok(!parts.body.includes("\nbottom"));
    joined += parts.body;
    const href = parts.nextHref;
    if (!href) break;
    const next = parseTicketPath(href).query;
    if (next.offset !== 2) {
      assert.equal(next.offset, 3);
      assert.equal(next.charOffset, undefined);
      break;
    }
    assert.ok(next.charOffset && next.charOffset > (charOffset ?? 0));
    offset = next.offset;
    charOffset = next.charOffset;
  }
  assert.equal(joined, longLine);
  const nextLinePage = ticketPageLines(text, { basePath: "eevee:t-1", offset: 3 });
  assert.equal(nextLinePage.structuredOutput.text, "bottom");
});

test("long Ticket brief resumes at first incomplete line when an early line is huge or budget stops", () => {
  const hugeLine = `BIG-LINE-BEGIN-${"x".repeat(120_000)}-HUGE-TAIL-SECRET`;
  const content = [
    "# Top",
    hugeLine,
    "after-huge-line",
    ...Array.from({ length: 40 }, (_, i) => `## S${i}\n\n${"word ".repeat(100)}`),
  ].join("\n");
  const brief = formatTicketBrief({ id: "t-2" as TicketId, content, revision: 3 });
  assert.ok(brief.includes(`eevee:t-2?revision=3&offset=2`), brief.slice(-400));
  assert.match(brief, /first incomplete line/i);
  assert.ok(!brief.includes("HUGE-TAIL-SECRET"));
  assert.ok(!brief.includes("after-huge-line"));

  const firstLineHuge = `${"z".repeat(100_000)}\nSECOND-LINE-SECRET`;
  const brief2 = formatTicketBrief({ id: "t-3" as TicketId, content: firstLineHuge, revision: 5 });
  assert.ok(brief2.includes(`eevee:t-3?revision=5&offset=1`), brief2.slice(-400));
  assert.ok(!brief2.includes("SECOND-LINE-SECRET"));
});

test("long Ticket brief bounds outline rows without expanding oversized headings into arrays", () => {
  const hugeHeading = `## ${"🚀".repeat(80_000)}`;
  const content = [
    "# Lead",
    ...Array.from({ length: 30_000 }, (_, i) => `## H${i}\n\n${"filler ".repeat(20)}`),
    hugeHeading,
  ].join("\n");
  const brief = formatTicketBrief({ id: "t-4" as TicketId, content, revision: 1 });
  assert.ok(estimateTokens(brief) <= 4096);
  const outlineText = brief.slice(brief.indexOf("Outline:"));
  for (const line of outlineText.split("\n"))
    assert.ok(line.length < 1000, `long line ${line.length}`);
  assert.match(brief, /more headings omitted/);
});

test("parseOpenRef only unwraps Ticket query URIs and never alters file or Worker URIs", () => {
  assert.deepEqual(parseOpenRef("eevee:t-12?revision=3&offset=8"), {
    kind: "ticket",
    ticketId: "t-12",
  });
  for (const uri of [
    "eevee:ws-1/src/a.ts",
    "eevee:work/src/a.ts?diff",
    "eevee:w-3?offset=2",
    "eevee:t-12",
  ]) {
    assert.deepEqual(parseOpenRef(uri), parseEeveeRef(uri), uri);
  }
  assert.equal(parseOpenRef("eevee:w-3?offset=2"), undefined);
});

test("parseTicketPath rejects unknown, duplicate, or malformed parameters and bad offsets", () => {
  assert.throws(() => parseTicketPath("eevee:t-1?rev=3"), /Unsupported Ticket link parameter/);
  assert.throws(() => parseTicketPath("eevee:t-1?revision=0"), /Invalid Ticket link revision/);
  assert.throws(
    () => parseTicketPath("eevee:t-1?offset=2&offset=3"),
    /Repeat Ticket link parameter/,
  );
  assert.throws(() => parseTicketPath("eevee:t-1?charOffset=-1"), /Invalid Ticket link charOffset/);
  assert.throws(() => ticketPageLines("a\nb", { basePath: "eevee:t-1", offset: 3 }), /beyond end/);
  assert.throws(
    () => ticketPageLines("abc", { basePath: "eevee:t-1", charOffset: 4 }),
    /beyond end of line/,
  );
});
