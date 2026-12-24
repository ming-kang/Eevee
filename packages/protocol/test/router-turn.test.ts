import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DATE_ANCHOR_ENTRY_KIND,
  isFramingEntry,
  ROUTER_RETRY_ENTRY_KIND,
  readsOnly,
  replaceableMessage,
  toolCallReadsOnly,
} from "../src/router-turn.ts";

const user = (id: number, kind = "pi.user") => ({
  id,
  kind,
  model: [{ role: "user", content: "Hello" }],
});
const reply = (id: number, ...calls: [name: string, args?: Record<string, unknown>][]) => ({
  id,
  kind: "pi.assistant",
  model: [
    {
      role: "assistant",
      content: [
        { type: "text", text: "Reply" },
        ...calls.map(([name, args], i) => ({
          type: "toolCall",
          id: `${id}-${i}`,
          name,
          arguments: args ?? {},
        })),
      ],
    },
  ],
});
const script = (id: number, toolCallId: string, ...calls: { name: string; args?: string }[]) => ({
  id,
  kind: "pi.tool-result",
  model: [{ role: "toolResult", content: [], toolCallId, details: { calls } }],
});

test("the latest message can be replaced until a reply changes something outside the chat", () => {
  assert.equal(replaceableMessage([]), undefined);
  assert.equal(replaceableMessage([user(1)]), 1);
  assert.equal(replaceableMessage([user(1), reply(2), user(3), reply(4)]), 3);
  assert.equal(replaceableMessage([user(1), reply(2), user(3, DATE_ANCHOR_ENTRY_KIND)]), 1);
  assert.equal(
    replaceableMessage([
      user(1),
      reply(2, ["read"], ["ticket", { action: "list" }], ["worker", { action: "trace" }]),
    ]),
    1,
  );
  for (const call of [
    ["ticket", { action: "create" }],
    ["worker", { action: "start" }],
    ["report", { action: "approve" }],
    ["ask_user", {}],
    ["bash", { command: "ls" }],
  ] as [string, Record<string, unknown>][])
    assert.equal(replaceableMessage([user(1), reply(2, call)]), undefined, call[0]);
  assert.equal(
    replaceableMessage([user(1), reply(2, ["ticket", { action: "create" }]), user(3), reply(4)]),
    3,
  );
});

test("work reported since, a compaction or a reset keeps the message as it was sent", () => {
  assert.equal(replaceableMessage([user(1), reply(2), user(3, "eevee.notice")]), undefined);
  assert.equal(
    replaceableMessage([{ ...user(5, "pi.compaction"), head: 1 }, user(1), reply(2)]),
    undefined,
  );
  assert.equal(replaceableMessage([user(1), { id: 2, kind: "pi.reset" }]), undefined);
});

test("a script counts by the calls it made, and an unfinished one counts as a change", () => {
  const turn = [user(1), reply(2, ["codemode"])];
  assert.equal(replaceableMessage(turn), undefined);
  assert.equal(replaceableMessage([...turn, script(3, "2-0")]), 1);
  assert.equal(
    replaceableMessage([
      ...turn,
      script(3, "2-0", { name: "read", args: '{"path":"a…' }, { name: "ls" }),
    ]),
    1,
  );
  assert.equal(
    replaceableMessage([
      ...turn,
      script(3, "2-0", { name: "ticket", args: '{"action":"create"}' }),
    ]),
    undefined,
  );
  assert.equal(
    replaceableMessage([...turn, script(3, "2-0", { name: "worker", args: '{"action":"read…' })]),
    undefined,
  );
});

test("collaboration mutations are not read-only while inspection actions are", () => {
  for (const [name, args] of [
    ["worker", { action: "send", workerId: "w-1", message: "more" }],
    ["worker", { action: "start" }],
    ["report", { action: "save", workerId: "w-1" }],
    ["ticket", { action: "accept" }],
  ] as const) {
    assert.equal(readsOnly(name, args), false);
  }
  for (const [name, args] of [
    ["worker", { action: "read" }],
    ["worker", { action: "trace" }],
    ["report", { action: "list" }],
    ["report", { action: "read" }],
    ["ticket", { action: "read" }],
    ["read", { path: "a.ts" }],
  ] as const) {
    assert.equal(readsOnly(name, args), true);
  }
  assert.equal(
    toolCallReadsOnly(
      "codemode",
      { code: "read(...)" },
      { calls: [{ name: "report", args: '{"action":"list"}' }] },
    ),
    true,
  );
  assert.equal(
    toolCallReadsOnly(
      "codemode",
      { code: "save(...)" },
      { calls: [{ name: "report", args: '{"action":"save"}' }] },
    ),
    false,
  );
  assert.equal(toolCallReadsOnly("codemode", {}, undefined), false);
});

test("a model-only retry note is framing and does not block replacing the prompt after a read-only turn", () => {
  assert.equal(isFramingEntry({ kind: ROUTER_RETRY_ENTRY_KIND }), true);
  const note = {
    id: 3,
    kind: ROUTER_RETRY_ENTRY_KIND,
    model: [{ role: "user", content: "Prior tool effects" }],
  };
  assert.equal(replaceableMessage([user(1), reply(2, ["read"]), note]), 1);
});
