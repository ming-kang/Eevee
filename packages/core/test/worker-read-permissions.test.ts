import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import { createReadTool } from "@earendil-works/pi-durable/tools";
import { TicketDoc, WorkerRunDoc } from "../src/docs.ts";
import { wrapUniversalRead } from "../src/extensions/router-read.ts";

type StoredWorker = {
  id: string;
  title: string;
  ticketId: string;
  reply?: { entryId: number };
  startedAt: number;
  updatedAt: number;
};

function wrappedRead(role: "worker" | "router") {
  const wrap = wrapUniversalRead(role, () => false);
  if (wrap.kind !== "tool") throw new Error("Expected a tool wrap.");
  return wrap.wrap(createReadTool());
}

function setup() {
  const tickets = new Map<
    string,
    { id: string; content: string; workerIds: string[]; revision: number; contentUpdatedAt: number }
  >([
    [
      "t-10",
      {
        id: "t-10",
        content:
          "# Own brief\n\nConclusion links: [peer](eevee:w-11/m-102) and [other](eevee:w-21/m-301).",
        workerIds: ["w-11", "w-12"],
        revision: 1,
        contentUpdatedAt: 1,
      },
    ],
    [
      "t-20",
      {
        id: "t-20",
        content: "# Other brief",
        workerIds: ["w-21"],
        revision: 1,
        contentUpdatedAt: 1,
      },
    ],
  ]);
  const workerList: StoredWorker[] = [
    {
      id: "w-11",
      title: "Peer",
      ticketId: "t-10",
      reply: { entryId: 102 },
      startedAt: 1,
      updatedAt: 1,
    },
    {
      id: "w-12",
      title: "Caller",
      ticketId: "t-10",
      reply: { entryId: 201 },
      startedAt: 2,
      updatedAt: 1,
    },
    {
      id: "w-21",
      title: "Other",
      ticketId: "t-20",
      reply: { entryId: 301 },
      startedAt: 3,
      updatedAt: 1,
    },
  ];
  const entries = new Map<number, { id: number; conversationId: number; model: unknown[] }>();
  const addEntry = (id: number, conversationId: number, text: string) =>
    entries.set(id, {
      id,
      conversationId,
      model: [{ role: "assistant", content: [{ type: "text", text }] }],
    });
  addEntry(101, 11, "PEER-OLD-SECRET");
  addEntry(102, 11, "PEER-LATEST-SECRET");
  addEntry(201, 12, "OWN-SELF-MESSAGE");
  addEntry(301, 21, "CROSS-SECRET");

  const runDoc = (conversationId: number) => {
    const w = workerList.find((item) => Number(item.id.slice(2)) === conversationId);
    return w ? { ticketId: w.ticketId, worker: w } : undefined;
  };
  const tx = {
    doc: async (doc: unknown, key: unknown, fallback?: unknown) => {
      if (doc === TicketDoc) {
        const ticket = tickets.get(String(key));
        return ticket ? { ticket } : (fallback ?? { ticket: undefined });
      }
      if (doc === WorkerRunDoc) return runDoc(Number(key));
      return undefined;
    },
    entry: async (id: number) => entries.get(id),
  };
  const apiFor = (conversationId: number) => ({
    conversationId: conversationId as never,
    commit: async <T>(fn: (tx: never) => Promise<T>) => fn(tx as never),
  });
  const tools = {
    worker: wrappedRead("worker"),
    router: wrappedRead("router"),
  };
  const call = async (
    role: "worker" | "router",
    conversationId: number,
    path: string,
    extra: Record<string, unknown> = {},
  ): Promise<ToolExecutionResult> => {
    const result = await tools[role].execute(
      { path, ...extra },
      apiFor(conversationId) as never,
      BACKGROUND_CONTEXT,
    );
    return result as ToolExecutionResult;
  };
  const textOf = (result: ToolExecutionResult) =>
    (result.output ?? []).map((part) => ("text" in part ? part.text : "")).join("\n");
  return { call, textOf };
}

test("Worker read rejects same-Ticket and cross-Ticket Worker summaries, exact messages and old messages even when links are in body", async () => {
  const { call, textOf } = setup();
  const ownConv = 12;
  const ownTicket = await call("worker", ownConv, "eevee:t-10");
  assert.equal(ownTicket.isError, undefined);
  assert.match(textOf(ownTicket), /eevee:w-11\/m-102/);
  assert.match(textOf(ownTicket), /eevee:w-21\/m-301/);

  for (const path of [
    "eevee:w-11",
    "eevee:w-11/m-102",
    "eevee:w-11/m-101",
    "eevee:w-21",
    "eevee:w-21/m-301",
    "eevee:t-20",
    "eevee:m-10",
    "eevee:w-12/m-102",
    "eevee:w-11/m-201",
    "eevee:guide/eevee-objects",
  ]) {
    const result = await call("worker", ownConv, path);
    assert.equal(result.isError, true, path);
    assert.doesNotMatch(textOf(result), /SECRET/, path);
  }

  const selfWorker = await call("worker", ownConv, "eevee:w-12");
  assert.equal(selfWorker.isError, undefined);
  const selfMessage = await call("worker", ownConv, "eevee:w-12/m-201");
  assert.equal(selfMessage.isError, undefined);
  assert.match(textOf(selfMessage), /OWN-SELF-MESSAGE/);
});

test("Worker read tool description points to own Ticket and history, not peer links", () => {
  const t = wrappedRead("worker");
  assert.match(t.description, /your Ticket/);
  assert.match(t.description, /history/);
  assert.match(t.description, /cannot be read/);
  assert.doesNotMatch(t.description, /eevee:w-2\b/);
});

test("Router read resolves exact Worker messages without falling back to latest reply and reports stale links as errors", async () => {
  const { call, textOf } = setup();
  const rootConv = 1;
  const oldExact = await call("router", rootConv, "eevee:w-11/m-101");
  assert.equal(oldExact.isError, undefined);
  assert.match(textOf(oldExact), /PEER-OLD-SECRET/);
  assert.doesNotMatch(textOf(oldExact), /PEER-LATEST-SECRET/);

  const latestExact = await call("router", rootConv, "eevee:w-11/m-102");
  assert.equal(latestExact.isError, undefined);
  assert.match(textOf(latestExact), /PEER-LATEST-SECRET/);

  for (const path of ["eevee:w-11/m-9999", "eevee:w-21/m-102"]) {
    const stale = await call("router", rootConv, path);
    assert.equal(stale.isError, true, path);
    assert.doesNotMatch(textOf(stale), /SECRET/, path);
  }
});
