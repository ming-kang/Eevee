import assert from "node:assert/strict";
import test from "node:test";
import { utils, write } from "@e965/xlsx";
import { readExcel } from "./excel.ts";
import { boundedBytes, checkOfficeSize, PreviewLimit } from "./limits.ts";
import { COLUMN_LIMIT, delimitedTable, ROW_LIMIT } from "./tables.ts";
import { wordElement } from "./word.ts";

test("CSV and TSV selections retain source lines across quoted fields, escaped quotes, BOM and CRLF", () => {
  const text = '\ufeffA,B,Empty\r\n"one,two","a""b\r\nc",\r\n3,4,5\r\n';
  const csv = delimitedTable("list", text, ",");
  assert.deepEqual(csv.rows, [
    { start: 1, end: 1, cells: ["A", "B", "Empty"] },
    { start: 2, end: 3, cells: ["one,two", 'a"b\nc', ""] },
    { start: 4, end: 4, cells: ["3", "4", "5"] },
  ]);
  assert.equal(csv.truncated, false);
  assert.deepEqual(delimitedTable("list", 'a\tb\r"c\td"\t', "\t").rows, [
    { start: 1, end: 1, cells: ["a", "b"] },
    { start: 2, end: 2, cells: ["c\td", ""] },
  ]);
  assert.deepEqual(delimitedTable("empty", "\ufeff", ",").rows, []);
});

test("delimited tables enforce both axis limits without an accidental extra blank row", () => {
  const full = "x\n".repeat(ROW_LIMIT);
  assert.equal(delimitedTable("rows", full, ",").truncated, false);
  const text = `${full}"last\nfield"\r\ntail`;
  const extra = delimitedTable("rows", text, ",");
  assert.ok(extra.next);
  assert.equal(extra.rows.length, ROW_LIMIT);
  const tail = delimitedTable("rows", text, ",", extra.next);
  assert.deepEqual(tail.rows, [
    extra.rows[0],
    { start: 501, end: 502, cells: ["last\nfield"] },
    { start: 503, end: 503, cells: ["tail"] },
  ]);
  assert.equal(tail.next, undefined);
  const wide = delimitedTable("wide", ",".repeat(COLUMN_LIMIT), ",");
  assert.equal(wide.truncated, true);
  assert.equal(wide.rows[0]?.cells.length, COLUMN_LIMIT);
});

for (const bookType of ["xlsx", "biff8"] as const) {
  test(`read multiple ${bookType} sheets including a truncated sparse sheet`, () => {
    const book = utils.book_new();
    const wide = utils.aoa_to_sheet([["Heading", 3]]);
    utils.sheet_add_aoa(wide, [["Too far"]], { origin: { r: 560, c: 55 } });
    utils.book_append_sheet(book, wide, "Wide");
    utils.book_append_sheet(book, utils.aoa_to_sheet([[true, "<script>", 42]]), "Totals");
    const bytes = write(book, { bookType, type: "array" });
    checkOfficeSize(bytes);
    const [one, two] = readExcel(bytes);
    assert.equal(one?.truncated, true);
    assert.equal(one?.rows.length, ROW_LIMIT);
    assert.equal(one?.columns?.length, COLUMN_LIMIT);
    assert.equal(two?.name, "Totals");
    assert.deepEqual(two?.rows[0]?.cells, ["TRUE", "<script>", "42"]);
  });
}

test("untrusted Word markup admits no attributes except local ids, safe links, spans and inline raster data", () => {
  const rule = (tag: string, attrs: Record<string, string> = {}) =>
    wordElement(tag, (key) => attrs[key] ?? null);
  assert.deepEqual(
    rule("p", { style: "display:none", class: "chat", onclick: "run()", id: "root" }),
    { kind: "tag", tag: "p", id: undefined },
  );
  assert.deepEqual(rule("td", { colspan: "2", rowspan: "0", width: "10" }), {
    kind: "tag",
    tag: "td",
    id: undefined,
    colSpan: 2,
    rowSpan: undefined,
  });
  for (const tag of ["script", "iframe", "style", "svg", "object", "template"])
    assert.equal(rule(tag).kind, "drop");
  for (const href of [
    "javascript:run()",
    "data:text/html,x",
    "#project",
    "//host",
    "/api/internal",
  ])
    assert.equal(rule("a", { href }).kind, "tag");
  assert.equal(rule("a", { href: "#fp-word-end" }).kind, "anchor");
  assert.equal(rule("a", { href: "https://example.org/" }).kind, "external");
  for (const src of ["https://example.org", "data:image/svg+xml;base64,AAAA", "data:text/html,x"])
    assert.equal(rule("img", { src }).kind, "text");
  const png = "data:image/png;base64,AAAA";
  assert.deepEqual(rule("img", { src: png, onerror: "run()" }), {
    kind: "image",
    src: png,
    alt: "",
  });
});

test("bounded reads stop when metadata or actual bytes exceed the limit", async () => {
  const bytes = await boundedBytes(new Response("ok"), 2);
  assert.equal(new TextDecoder().decode(bytes), "ok");
  for (const length of [undefined, "2", "5000000"]) {
    let canceled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        canceled = true;
      },
    });
    await assert.rejects(
      boundedBytes(
        new Response(stream, { headers: length ? { "content-length": length } : {} }),
        3,
      ),
      PreviewLimit,
    );
    assert.ok(canceled);
  }
});

test("Office ZIP rejected before parsing when expansion exceeds budget", () => {
  const bytes = new ArrayBuffer(4 + 46 + 22);
  const view = new DataView(bytes);
  view.setUint32(0, 0x04034b50, true);
  view.setUint32(4, 0x02014b50, true);
  view.setUint32(4 + 24, 70 * 1024 ** 2, true);
  view.setUint32(50, 0x06054b50, true);
  view.setUint16(50 + 10, 1, true);
  view.setUint32(50 + 16, 4, true);
  assert.throws(() => checkOfficeSize(bytes), PreviewLimit);
  assert.throws(() => readExcel(new TextEncoder().encode("not a workbook").buffer));
});
