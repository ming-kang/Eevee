import assert from "node:assert/strict";
import test from "node:test";
import { putToast, removeToast } from "./toast-list.ts";

type Item = { id: number; key?: string; title: string; tone?: string; durationMs?: number };

test("keyed toasts replace in place without stacking; unkeyed keep queue order", () => {
  let items: Item[] = [];
  items = putToast(items, { id: 1, title: "a" });
  items = putToast(items, { id: 2, key: "save:1", title: "失败", tone: "error" });
  items = putToast(items, { id: 3, key: "save:2", title: "另一项失败", tone: "error" });
  items = putToast(items, { id: 4, key: "save:1", title: "角色已保存", tone: "success" });
  assert.equal(items.length, 3);
  assert.equal(items[1]?.id, 4);
  assert.equal(items[1]?.title, "角色已保存");
  assert.equal(items[2]?.title, "另一项失败");
});

test("queue stays bounded at four and transient successes never evict persistent errors", () => {
  let items: Item[] = [];
  for (let i = 1; i <= 4; i++) {
    items = putToast(items, {
      id: i,
      key: `err${i}`,
      title: `错误${i}`,
      tone: "error",
      durationMs: 0,
    });
  }
  items = putToast(items, { id: 5, key: "success", title: "短暂成功", tone: "success" });
  assert.equal(items.length, 4);
  assert(
    !items.some((item) => item.id === 5),
    "incoming transient success cannot displace persistent errors",
  );

  let mixed: Item[] = [
    { id: 1, key: "stream", title: "流断开", tone: "error", durationMs: 0 },
    { id: 2, key: "list", title: "列表失败", tone: "error", durationMs: 0 },
    { id: 3, key: "s1", title: "已保存", tone: "success" },
    { id: 4, key: "s2", title: "已复制", tone: "info" },
  ];
  mixed = putToast(mixed, { id: 5, key: "save", title: "保存失败", tone: "error", durationMs: 0 });
  assert.equal(mixed.length, 4);
  assert.deepEqual(
    mixed.map((item) => item.id),
    [1, 2, 4, 5],
  );
  assert(mixed.some((item) => item.key === "stream"));
  assert(mixed.some((item) => item.key === "list"));
  assert(!mixed.some((item) => item.key === "s1"), "oldest transient is evicted first");

  const allErrors = items;
  const pushedNewError = putToast(allErrors, {
    id: 6,
    key: "err5",
    title: "新持续错误",
    tone: "error",
    durationMs: 0,
  });
  assert.equal(pushedNewError.length, 4, "all-error queue still bounded, never unbounded");
  assert(pushedNewError.some((item) => item.id === 6));
});

test("unkeyed toasts also respect the cap and oldest non-error eviction", () => {
  let items: Item[] = [];
  for (let i = 1; i <= 4; i++)
    items = putToast(items, { id: i, title: `plain-${i}`, tone: "info" });
  items = putToast(items, { id: 5, title: "plain-5", tone: "info" });
  assert.deepEqual(
    items.map((item) => item.id),
    [2, 3, 4, 5],
  );
});

test("removeToast by key or id removes only the matching notification", () => {
  const items = [
    { id: 1, key: "a", title: "a" },
    { id: 2, key: "b", title: "b" },
    { id: 3, title: "plain" },
  ];
  assert.deepEqual(
    removeToast(items, "a").map((item) => item.id),
    [2, 3],
  );
  assert.deepEqual(
    removeToast(items, 2).map((item) => item.id),
    [1, 3],
  );
  assert.equal(removeToast(items, "missing").length, 3);
});
