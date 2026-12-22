import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveFileFocus } from "./document-quote.ts";
import { bestOccurrence } from "./quote-locator.ts";

const paragraphs = [
  "电脑刚连上网，用 DHCP 自动拿到 IP 地址。",
  "DHCP 租约到期后，DHCP 客户端会续约。",
  "输入网址后，用 DNS 把域名换成 IP 地址。",
].map((text) => text.replace(/\s+/g, ""));
const text = paragraphs.join("");
const linesAt = (index: number) => {
  let line = 1;
  let end = 0;
  for (const paragraph of paragraphs) {
    end += paragraph.length;
    if (index < end) break;
    line += 2;
  }
  return { start: line, end: line };
};
const around = (found: ReturnType<typeof bestOccurrence>) =>
  found && text.slice(found.from - 2, found.to + 2);

test("a repeated word is found where it was quoted, not where it first appears", () => {
  const quote = { excerpt: "DHCP", start: 3, end: 3 };
  const second = { before: "DHCP 租约到期后，", after: " 客户端会续约。" };
  assert.equal(
    around(bestOccurrence(text, { ...quote, context: second }, linesAt)),
    "后，DHCP客户",
  );
  const moved = { ...quote, start: 40, end: 40, context: second };
  assert.equal(around(bestOccurrence(text, moved, linesAt)), "后，DHCP客户");
  const first = { excerpt: "DHCP", start: 1, end: 1 };
  assert.equal(around(bestOccurrence(text, first, linesAt)), "，用DHCP自动");
});

test("a quote is found across line breaks and formatting, and reported once it is gone", () => {
  const spanning = { excerpt: "自动拿到\n IP 地址。\nDHCP 租约", start: 1, end: 3 };
  assert.equal(around(bestOccurrence(text, spanning, linesAt)), "CP自动拿到IP地址。DHCP租约到期");
  assert.equal(bestOccurrence(text, { excerpt: "ARP" }, linesAt), undefined);
  assert.equal(bestOccurrence(text, { excerpt: " \n" }, linesAt), undefined);
});

test("a rendered quote keeps its lines although the source spells it with markup", () => {
  const source = "用 **DHCP** 自动\n拿到地址\n";
  const focus = { start: 1, end: 2, excerpt: "DHCP 自动 拿到" };
  assert.deepEqual(resolveFileFocus(source, focus), { kind: "changed" });
  assert.deepEqual(resolveFileFocus(source, { ...focus, context: { before: "用 ", after: "" } }), {
    kind: "match",
    start: 1,
    end: 2,
    verified: false,
  });
});
