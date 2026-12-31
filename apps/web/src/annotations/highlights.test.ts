import assert from "node:assert/strict";
import test from "node:test";
import { type Annotation, ProjectId, TicketId, WorkerId } from "@eevee/protocol";
import {
  findDomDraftRange,
  findUniqueIndex,
  highlightScope,
  locateInChunks,
  pointInRects,
} from "./highlights.ts";

test("unique match avoids ambiguous or empty excerpts", () => {
  assert.equal(
    findUniqueIndex("林守拙：我们那时候不戴表，谁兜里揣块表那是稀罕物。", "我们那时候不戴表"),
    4,
  );
  assert.equal(findUniqueIndex("钟 高 钟", "钟"), -1);
  assert.equal(findUniqueIndex("没有这段", "缺席"), -1);
  assert.equal(findUniqueIndex("只有空白   ", "   "), -1);
});

test("locateInChunks maps a unique cross-node excerpt back to exact text node offsets", () => {
  const chunks = ["林守拙：我", "们那时候", "不戴表，谁兜里揣块表", "那是稀罕物。"];
  const hit = locateInChunks(chunks, "我们那时候不戴表");
  assert.deepEqual(hit, { startChunk: 0, startOffset: 4, endChunk: 2, endOffset: 3 });
  assert.deepEqual(locateInChunks(chunks, "们那时候不戴表"), {
    startChunk: 1,
    startOffset: 0,
    endChunk: 2,
    endOffset: 3,
  });
  assert.equal(locateInChunks(chunks, "不存在"), undefined);
  assert.equal(locateInChunks(["钟在这里，钟在那里"], "钟"), undefined);
});

test("relocation scopes are bound to the exact current ticket, file or message", () => {
  const projectId = ProjectId.parse("p-aaaaaaaaaa");
  const t1 = TicketId.from(1);
  const t2 = TicketId.from(2);
  const ticketItem: Annotation = {
    source: { kind: "ticket", ticketId: t1, title: "一" },
    excerpt: "我们那时候不戴表",
  };
  assert.equal(
    highlightScope(ticketItem, projectId, { view: "ticket", ticketId: t1 }),
    ".td-prose",
  );
  assert.equal(highlightScope(ticketItem, projectId, { view: "ticket", ticketId: t2 }), undefined);
  assert.equal(highlightScope(ticketItem, projectId, { view: "board" }), undefined);

  const fileItem: Annotation = {
    source: { kind: "file", workspace: "ws-1", path: "043.txt" },
    excerpt: "我们那时候不戴表",
  };
  assert.ok(highlightScope(fileItem, projectId, { view: "file", path: "043.txt", ws: "ws-1" }));
  assert.equal(
    highlightScope(fileItem, projectId, { view: "file", path: "043.txt", ws: "ws-2" }),
    undefined,
  );
  assert.equal(
    highlightScope(fileItem, projectId, { view: "file", path: "044.txt", ws: "ws-1" }),
    undefined,
  );

  const msgItem: Annotation = {
    source: { kind: "message", conversationId: 3, key: "42:0" },
    excerpt: "我们那时候不戴表",
  };
  const boardScopes = highlightScope(msgItem, projectId, { view: "board" });
  assert.equal(boardScopes, '.ct-session[data-agent="router"] [data-ct-quote="42"]');
  assert.equal(highlightScope(msgItem, projectId, { view: "ticket", ticketId: t1 }), undefined);
  const historyScopes = highlightScope(msgItem, projectId, { view: "history" });
  assert.ok(historyScopes?.includes('data-conversation-id="3"'));

  const workerMsg: Annotation = {
    source: { kind: "message", ticketId: t1, conversationId: 9, key: "55:0" },
    excerpt: "我们那时候不戴表",
  };
  const openTicket = { view: "ticket", ticketId: t1 } as const;
  assert.equal(highlightScope(workerMsg, projectId, openTicket), undefined);
  assert.equal(
    highlightScope(workerMsg, projectId, { ...openTicket, workerId: WorkerId.from(8) }),
    undefined,
  );
  const ownReply = highlightScope(workerMsg, projectId, {
    ...openTicket,
    workerId: WorkerId.from(9),
  });
  assert.equal(ownReply, '.ct-session[data-agent="worker"] [data-ct-quote="55"]');
  assert.equal(highlightScope(workerMsg, projectId, { view: "ticket", ticketId: t2 }), undefined);
  assert.equal(
    findDomDraftRange(ticketItem, projectId, { view: "ticket", ticketId: t2 }),
    undefined,
  );
});

test("hit-test points must lie inside painted range rects, not snapped blank margins", () => {
  const rects = [{ left: 100, top: 200, right: 220, bottom: 222 }];
  assert.equal(pointInRects(160, 210, rects), true);
  assert.equal(pointInRects(500, 210, rects), false);
  assert.equal(pointInRects(160, 620, rects), false);
});
