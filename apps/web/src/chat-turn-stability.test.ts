import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryModelMessagePayload, EntryRecordPayload, LiveState } from "@eevee/protocol";
import { projectChatRows } from "./chat-work.ts";
import { groupModelErrorItems } from "./model-error-groups.ts";
import { questionRows } from "./question-transcript.ts";
import { createRowKeys } from "./row-keys.ts";
import {
  type Prose,
  reduceSettledTranscript,
  reduceTranscript,
  splitLiveTranscript,
  type TranscriptItem,
  turnAfter,
} from "./transcript.ts";
import { findMatches, focusRow } from "./transcript-targets.ts";
import { chatWorkOpen } from "./work-summary.ts";
import { rememberFold } from "./worked-folds.ts";

const txt = (text: string) => ({ type: "text", text });
const think = (thinking: string) => ({ type: "thinking", thinking });
const call = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: {} });
type Entries = readonly EntryRecordPayload[];
type Rows = readonly TranscriptItem[];
type Split = { prefix: Rows; tail: Rows };
type State = [Entries, LiveState | undefined];
type Part = ReturnType<typeof txt | typeof think | typeof call>;
const entry = (
  id: number,
  kind: string,
  message: EntryModelMessagePayload,
  data?: unknown,
): EntryRecordPayload => ({
  id,
  conversationId: 1,
  kind,
  model: [{ ...message, timestamp: 1000 * id }],
  data,
});
const user = (id: number) => entry(id, "pi.user", { role: "user", content: "核对附件" });
const assistant = (id: number, ...content: Part[]) =>
  entry(id, "pi.assistant", {
    role: "assistant",
    content,
    stopReason: content.some((p) => p.type === "toolCall") ? "toolUse" : "stop",
  });
const result = (id: number, tool: ReturnType<typeof call>) =>
  entry(id, "pi.tool-result", {
    role: "toolResult",
    toolCallId: tool.id,
    toolName: tool.name,
    content: "ok",
  });
const report = (id: number) =>
  entry(
    id,
    "eevee.notice",
    { role: "user", content: "Worker reply" },
    {
      type: "worker_replies",
      replies: [
        {
          ticketId: "t-1",
          title: "复核",
          body: "Done.",
          status: "replied",
          workerId: "w-1",
          editedPaths: [],
        },
      ],
    },
  );
const task = (id: number) =>
  entry(
    id,
    "eevee.task-notification",
    { role: "user", content: "Background task task-7 completed." },
    { taskId: "task-7", command: "npm test", status: "completed", exitCode: 0 },
  );
const live = (taskId: number, ...content: Part[]) =>
  ({
    run: { taskId, inputs: [], turns: 0 },
    ...(content.length && { generation: { attempt: 1, message: { role: "assistant", content } } }),
  }) as unknown as LiveState;
const rowsOf = ({ prefix, tail }: Split) => [...prefix, ...tail];
function project({ prefix, tail }: Split, session?: LiveState) {
  const grouped = groupModelErrorItems(prefix, tail, session);
  const questions = new Map();
  const first = questionRows(grouped.prefix, questions, undefined, true);
  const next = questionRows(grouped.tail, questions, first.seen, true);
  return projectChatRows(first.rows, next.rows, { busy: !!session?.run });
}
function display(entries: Entries, session?: LiveState) {
  const split = splitLiveTranscript(reduceSettledTranscript(entries), session);
  const projected = project(split, session);
  return { ...projected, raw: rowsOf(split), rows: rowsOf(projected) };
}
const isReply = (row: TranscriptItem): row is Prose =>
  row.kind === "assistant" && !row.streaming && !row.interim && !!row.text.trim();
const work = (rows: Rows) => rows.filter((row) => row.kind === "worked");
const read = call("a", "read");
const edit = call("b", "edit");
const hidden = call("c", "worker");
const shell = call("d", "bash");
const lookup = call("e", "read");
const started = [user(1), assistant(2, think("逐项检查"), txt("正在核对"), read), result(3, read)];
const original = [
  ...started,
  assistant(4, think("更新文件"), edit),
  result(5, edit),
  assistant(6, txt("第一次完成")),
];
const notified = [...original, report(7)];
const checking = [...notified, assistant(8, think("复核进度"), hidden), result(9, hidden)];
const modified = [...checking, assistant(10, think("执行命令"), shell), result(11, shell)];
const second = [...modified, assistant(12, think("汇总"), txt("第二次完成"))];
const announced = [...second, task(13)];
const postTask = [...announced, assistant(14, think("检查结果"), lookup), result(15, lookup)];
const final = [...postTask, assistant(16, think("整理"), txt("第三次完成"))];
function replay() {
  const frames: (ReturnType<typeof display> & {
    session?: LiveState;
    ids: string[];
    expected: string[];
  })[] = [];
  const keys = createRowKeys();
  function push(entries: Entries, session?: LiveState) {
    const frame = display(entries, session);
    const rowKey = keys(frame.prefix, frame.tail);
    frames.push({
      ...frame,
      session,
      ids: frame.rows.map(rowKey),
      expected: entries
        .filter((e) => e.kind === "pi.assistant" && e.model?.[0]?.stopReason === "stop")
        .map((e) => `${e.id}:0`),
    });
  }
  function stream(entries: Entries, id: number, thought: string, text = "") {
    for (let i = 1; i <= 6; i++) push(entries, live(id, think(thought.repeat(i))));
    for (let i = 1; i <= text.length; i++)
      push(entries, live(id, think(thought.repeat(6)), txt(text.slice(0, i))));
  }
  push([user(1)]);
  push([user(1)], live(1, think("逐项检查"), txt("正在核对"), read));
  push(started, live(1));
  stream(started, 1, "更新");
  push(started, live(1, think("更新文件"), edit));
  stream(original.slice(0, -1), 1, "汇总", "第一次完成");
  push(original);
  stream(notified, 2, "复核");
  push(notified, live(2, think("复核进度"), hidden));
  push(checking, live(2));
  stream(checking, 2, "执行");
  push(checking, live(2, think("执行命令"), shell));
  stream(modified, 2, "汇总", "第二次完成");
  push(second);
  stream(announced, 3, "检查");
  push(announced, live(3, think("检查结果"), lookup));
  push(postTask, live(3));
  stream(postTask, 3, "整理", "第三次完成");
  push(final);
  return frames;
}
const frames = replay();

test("A1 Worker / task 通知后，直接 thinking 和 worked.liveThinking 都不得裸露在已确认回复下", () => {
  [notified, checking, announced, postTask].forEach((entries, i) => {
    const { raw, rows } = display(entries, live(i < 2 ? 2 : 3, think("核对中")));
    const notice = raw.findLast((row) => row.kind === "notice");
    assert.ok(notice?.kind === "notice");
    if (i < 2) assert.equal(notice?.sources?.[0]?.ticketId, "t-1");
    else assert.equal(notice?.task?.taskId, "task-7");
    const asked = turnAfter(raw).asked;
    assert.equal(asked, false);
    const after = rows.slice(rows.findLastIndex(isReply) + 1);
    assert.ok(!after.some((row) => row.kind === "assistant" && !row.text && row.thinking));
  });
});

test("A2 从后台思考到隐藏工具、可见命令、正式回复，只用一个原位工作条且身份固定", () => {
  const keys = createRowKeys();
  const states: State[] = [
    [notified, live(2, think("核对"))],
    [notified, live(2, hidden)],
    [checking, live(2)],
    [checking, live(2, think("执行"))],
    [checking, live(2, shell)],
    [modified, live(2, think("汇总"))],
    [modified, live(2, txt("第二"))],
    [second, undefined],
  ];
  const timeline = states.map(([entries, session]) => {
    const { prefix, tail, rows } = display(entries, session);
    const identity = keys(prefix, tail);
    return rows
      .slice(rows.findIndex((row) => row.key === "6:0") + 1)
      .filter((item) => !("text" in item) || !item.text)
      .map((row) => [row.kind, row.key, identity(row)]);
  });
  assert.ok(timeline.every((state) => state.length === 1 && state[0]?.[0] === "worked"));
  assert.equal(new Set(timeline.map((state) => JSON.stringify(state[0]))).size, 1);
});

test("A3 后台 read 协调之后确有新回复时，在回复前保留一条折叠摘要", () => {
  const { rows } = display(final);
  const followup = rows.slice(rows.findIndex((row) => row.key === "12:0") + 1);
  assert.deepEqual(
    followup.map((row) => row.kind),
    ["worked", "assistant"],
  );
  assert.ok(followup[0]?.kind === "worked");
  assert.deepEqual(chatWorkOpen(followup[0], false, false), { tools: false, thoughts: false });
});

test("A4 多帧回放：已确认正文的 key、索引、React 身份保持不变，顺序单调追加", () => {
  assert.ok(frames.length >= 30 && frames.length <= 100);
  const settled = new Map<string, (string | number | undefined)[]>();
  for (const { rows, expected, ids } of frames) {
    assert.deepEqual(
      rows.filter(isReply).map((row) => row.key),
      expected,
    );
    assert.equal(new Set(ids).size, ids.length);
    for (const key of expected) {
      const at = rows.findIndex((row) => row.key === key);
      const row = rows[at];
      assert.ok(row && isReply(row));
      const actual = [at, ids[at], row.text];
      if (!settled.has(key)) settled.set(key, actual);
      assert.deepEqual(actual, settled.get(key));
    }
  }
});

test("A5 多帧回放：只有定稿正文可以成为独立 Assistant 操作行候选", () => {
  const mismatch = [];
  for (const [index, { rows, expected }] of frames.entries()) {
    const candidates = rows
      .filter((row) => row.kind === "assistant" && !row.streaming && row.text.trim())
      .map((row) => row.key);
    if (JSON.stringify(candidates) !== JSON.stringify(expected))
      mismatch.push({ index, candidates, expected });
  }
  assert.equal(mismatch.length, 0);
});

test("A6 实际 splitLiveTranscript 切点：同一帧一次归并和分批归并一致", () => {
  for (const { raw, rows, session } of frames)
    assert.deepEqual(rows, rowsOf(project({ prefix: raw, tail: [] }, session)));
});

test("A7 任意切点契约：Worker 先到，用户在同一回合加入，分批不能丢失先前 read", () => {
  const raw = reduceTranscript([
    report(1),
    assistant(2, read),
    result(3, read),
    user(4),
    assistant(5, txt("完成")),
  ]);
  const one = rowsOf(project({ prefix: raw, tail: [] }));
  const prefix = raw.slice(0, 2),
    tail = raw.slice(2);
  const split = rowsOf(project({ prefix, tail }));
  assert.ok(work(one).some((row) => row.steps.some((step) => step.key === "a")));
  assert.deepEqual(split, one);
});

test("a busy notification holds its place between deltas; idle and explicit reveal do not leak hidden coordination", () => {
  const raw = reduceTranscript(checking);
  const active = projectChatRows(raw, [], { busy: true });
  const status = active.tail.at(-1);
  assert.ok(active.background && status?.kind === "worked" && status.followup && status.live);
  assert.equal(focusRow(rowsOf(active), "tool:8:0:c"), undefined);
  const reveal = projectChatRows(raw, [], { reveal: "tool:8:0:c" });
  assert.deepEqual(focusRow(rowsOf(reveal), "tool:8:0:c"), { key: status.key, stepKey: "c" });
  assert.ok(
    rowsOf(projectChatRows(raw, [], { reveal: "7:0" })).some((row) => row.kind === "notice"),
  );
  assert.deepEqual(rowsOf(projectChatRows(raw, [])), display(original).rows);
  assert.equal(display(second, live(2)).rows.at(-1)?.key, "12:0");
});

const initial = [user(1), assistant(2, think("先读"), read), result(3, read)];
const narrated = [...initial, assistant(4, think("修订"), txt("准备编辑"), edit), result(5, edit)];
const done = [...narrated, assistant(6, txt("完成"))];
test("B1 中途旁白不应切碎一个工作区，也不能丢弃旁白搜索或工具定位", () => {
  const { rows } = display(done);
  const matches = findMatches(rows, "准备编辑");
  const target = focusRow(rows, "tool:4:0:b");
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["user", "worked", "assistant"],
  );
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.groupKey, rows[1]?.key);
  assert.deepEqual(target, { key: rows[1]?.key, stepKey: "b" });
  assert.deepEqual(focusRow(rows, "4:0"), { key: rows[1]?.key, stepKey: matches[0]?.key });
  assert.ok(rows[1]?.kind === "worked");
  assert.deepEqual(chatWorkOpen(rows[1], false, false, matches[0]?.key), {
    tools: false,
    thoughts: true,
  });
});

test("B2 工具已出现，后续同一生成追加文字：同一工具的 group、React/fold 身份与显式展开选择不变", () => {
  const keys = createRowKeys();
  const choices = new Map<string, boolean>();
  const settled = [...initial, assistant(4, think("修订"), edit, txt("准备编辑")), result(5, edit)];
  const states: State[] = [
    [initial, live(1, think("修订"), edit)],
    [initial, live(1, think("修订"), edit, txt("准备编辑"))],
    [settled, live(1)],
    [settled, live(1, txt("完成"))],
    [[...settled, assistant(6, txt("完成"))], undefined],
  ];
  const timeline = states.map(([entries, session], index) => {
    const { prefix, tail, rows } = display(entries, session);
    const rowKey = keys(prefix, tail);
    const group = work(rows).find((row) => row.steps.some((step) => step.key === "b"));
    assert.ok(group);
    const identity = rowKey(group);
    const foldKey = JSON.stringify(["p-test", 1, identity]);
    if (index === 0) rememberFold(choices, foldKey, true);
    return {
      chunk: tail.includes(group) ? "tail" : "prefix",
      key: group.key,
      identity,
      open: chatWorkOpen(group, !!choices.get(foldKey), false).tools,
    };
  });
  assert.ok(timeline.every((row) => row.open));
  assert.equal(new Set(timeline.map((row) => row.identity)).size, 1);
  assert.equal(new Set(timeline.map((row) => row.key)).size, 1);
});

test("B3 对照：没有 interim 分割时，raw autoOpen 改变不应翻转 chat 的实际展开选择", () => {
  const keys = createRowKeys();
  const states: State[] = [
    [initial, live(1, think("总结"))],
    [initial, live(1, txt("完成"))],
    [[...initial, assistant(4, txt("完成"))], undefined],
  ];
  const trace = states.map(([entries, session]) => {
    const { prefix, tail, raw, rows } = display(entries, session);
    const group = work(rows)[0];
    assert.ok(group);
    const id = keys(prefix, tail)(group);
    return {
      key: group.key,
      id,
      raw: work(raw)[0]?.autoOpen,
      chat: group.autoOpen,
      explicit: chatWorkOpen(group, true, false).tools,
      default: chatWorkOpen(group, false, false).tools,
    };
  });
  assert.ok(
    trace.every(
      (row) => row.explicit && !row.default && row.id === trace[0]?.id && row.key === trace[0]?.key,
    ),
  );
});
