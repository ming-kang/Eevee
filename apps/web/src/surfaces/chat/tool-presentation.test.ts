import assert from "node:assert/strict";
import test from "node:test";
import {
  asConversationView,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type TranscriptItem,
} from "@eevee/protocol";
import {
  type DispatchStep,
  type NoticeRow,
  projectHistory,
  type ToolStep,
  timeline,
} from "./timeline.ts";
import {
  closeWorkerTasks,
  dispatchWorkLine,
  noticeWorkLine,
  pairDispatches,
  plainSummary,
  summaryCoversBodyText,
  toolInputDetail,
  toolItemState,
  toolLineContent,
  workerIds,
  workerMessageText,
  workerToolLine,
} from "./work-model.ts";

const text = (value: string) => ({ type: "text", text: value });
const call = (id: string, name: string, args: Record<string, unknown>) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
function entry(
  id: number,
  kind: string,
  message?: EntryModelMessagePayload,
  data?: unknown,
): TranscriptItem {
  const payload: EntryRecordPayload = {
    id,
    conversationId: 1,
    kind,
    byTaskId: id + 100,
    ...(message && { model: [{ timestamp: id * 1000, ...message }] }),
    ...(data !== undefined && { data }),
  };
  const item = asConversationView({ conversation: { id: 1 }, entries: [payload], docs: {} })
    .entries[0];
  assert.ok(item);
  return { kind: "entry", entry: item };
}
function singleTool(items: readonly TranscriptItem[]): ToolStep {
  const found = timeline(projectHistory(items))
    .flatMap((r) => (r.kind === "process" ? r.steps : []))
    .find((s): s is ToolStep => s.kind === "tool");
  assert.ok(found);
  return found;
}

test("worker start line uses Start Worker, workerId and prompt summary without markdown syntax or receipt", () => {
  const prompt = "负责第三轮 **工具状态** 与协作分组\n- 先写红灯\n- 再跑 `双核` 验证";
  const step = singleTool([
    entry(1, "pi.assistant", {
      role: "assistant",
      content: [
        call("w1", "worker", { action: "start", ticketId: "t-56", title: "03 分组", prompt }),
      ],
    }),
    entry(2, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "w1",
      toolName: "worker",
      content: [text("Started Worker w-155690 on t-56.")],
      isError: false,
      details: { workerId: "w-155690", ticketId: "t-56" },
    }),
  ]);
  const view = workerToolLine(step, "zh-CN");
  assert.equal(view.type, "Start Worker");
  assert.equal(view.state, "done");
  assert.equal(view.mono, false);
  assert.ok(view.content.includes("w-155690"));
  assert.ok(
    view.content.includes("负责第三轮 工具状态 与协作分组") ||
      view.content.includes("负责第三轮工具状态"),
  );
  assert.ok(
    !view.content.includes("**") && !view.content.includes("`") && !view.content.includes("\n"),
  );
  assert.ok(!view.content.includes("Started Worker"));
});

test("worker start without workerId falls back to #ticketId and never prints undefined", () => {
  const step = singleTool([
    entry(1, "pi.assistant", {
      role: "assistant",
      content: [call("w1", "worker", { action: "start", ticketId: "t-9", prompt: "启动排查" })],
    }),
  ]);
  const view = workerToolLine(step, "zh-CN");
  assert.equal(view.type, "Start Worker");
  assert.ok(view.content.startsWith("#t-9"));
  assert.ok(!view.content.includes("undefined"));
});

test("worker send line is Router → Worker with message summary and failed state on error", () => {
  const ok = singleTool([
    entry(1, "pi.assistant", {
      role: "assistant",
      content: [
        call("s1", "worker", {
          action: "send",
          workerId: "w-155690",
          message: "正文优先，展开别先放参数",
        }),
      ],
    }),
    entry(2, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "s1",
      toolName: "worker",
      content: [text("Sent to Worker w-155690 on t-56.")],
      isError: false,
      details: { workerId: "w-155690", ticketId: "t-56" },
    }),
  ]);
  const okView = workerToolLine(ok, "zh-CN");
  assert.equal(okView.type, "Router → Worker");
  assert.equal(okView.state, "done");
  assert.ok(okView.content.includes("w-155690 · "));
  assert.ok(okView.content.includes("正文优先"));
  assert.ok(!okView.content.includes("Sent to Worker"));

  const failed = singleTool([
    entry(3, "pi.assistant", {
      role: "assistant",
      content: [call("s2", "worker", { action: "send", workerId: "w-2", message: "追问" })],
    }),
    entry(4, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "s2",
      toolName: "worker",
      content: [text("Worker w-2 is closed.")],
      isError: true,
      details: { workerId: "w-2", ticketId: "t-56" },
    }),
  ]);
  const failedView = workerToolLine(failed, "zh-CN");
  assert.equal(failedView.state, "failed");
  assert.equal(failedView.type, "Router → Worker");
  assert.ok(failedView.content.includes("w-2"));
});

test("worker close unfinished maps to warning with task list; closed maps to done; toolInputDetail avoids JSON and hides only header-covered args", () => {
  const busy = singleTool([
    entry(1, "pi.assistant", {
      role: "assistant",
      content: [call("c1", "worker", { action: "close", workerId: "w-155690" })],
    }),
    entry(2, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "c1",
      toolName: "worker",
      content: [text("closed: false\nreason: background_tasks_active")],
      isError: false,
      details: {
        workerId: "w-155690",
        ticketId: "t-56",
        closed: false,
        reason: "background_tasks_active",
        tasks: [{ id: "task-12", status: "running", command: "node verify.mjs --firefox" }],
      },
    }),
  ]);
  assert.equal(toolItemState(busy), "warning");
  const busyView = workerToolLine(busy, "zh-CN");
  assert.equal(busyView.type, "Close Worker");
  assert.equal(busyView.state, "warning");
  assert.ok(busyView.content.includes("w-155690"));
  assert.ok(!busyView.content.includes("background_tasks_active"));
  assert.deepEqual(closeWorkerTasks(busy.details), [
    { id: "task-12", status: "running", command: "node verify.mjs --firefox" },
  ]);

  const closed = singleTool([
    entry(3, "pi.assistant", {
      role: "assistant",
      content: [call("c2", "worker", { action: "close", workerId: "w-3" })],
    }),
    entry(4, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "c2",
      toolName: "worker",
      content: [text("Closed Worker w-3 on t-56.")],
      isError: false,
      details: { workerId: "w-3", ticketId: "t-56", closed: true },
    }),
  ]);
  assert.equal(toolItemState(closed), "done");
  assert.equal(workerToolLine(closed, "zh-CN").type, "Close Worker");

  const bash = singleTool([
    entry(5, "pi.assistant", {
      role: "assistant",
      content: [call("b1", "bash", { command: "npm run check", timeout: 30 })],
    }),
    entry(6, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "b1",
      toolName: "bash",
      content: [text("ok")],
      isError: false,
    }),
  ]);
  const bashLine = toolLineContent(bash, "退出码");
  assert.equal(
    toolInputDetail(bash, { headerText: bashLine, headerClipped: true }),
    "npm run check\ntimeout: 30",
  );
  assert.equal(
    toolInputDetail(bash, { headerText: bashLine, headerClipped: false }),
    "timeout: 30",
  );
  assert.ok(
    !toolInputDetail(bash, { headerText: bashLine, headerClipped: true })?.includes('"command"'),
  );
  const read = singleTool([
    entry(7, "pi.assistant", {
      role: "assistant",
      content: [call("r1", "read", { path: "a.ts" })],
    }),
    entry(8, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "r1",
      toolName: "read",
      content: [text("file body")],
      isError: false,
    }),
  ]);
  assert.equal(
    toolInputDetail(read, { headerText: toolLineContent(read, "退出码"), headerClipped: false }),
    undefined,
  );
});

test("noticeWorkLine distinguishes Worker → Router active message, reply, stopped and failed; dispatchWorkLine is Router → Worker", () => {
  const base = { kind: "notice" as const, key: "n", entryId: 7 };
  const active: NoticeRow = {
    ...base,
    source: "worker",
    workerId: "w-155690" as NoticeRow["workerId"],
    ticketId: "t-56" as NoticeRow["ticketId"],
    text: "有个**取舍**想确认一下",
  };
  const activeLine = noticeWorkLine(active, "zh-CN");
  assert.equal(activeLine.type, "Worker → Router");
  assert.equal(activeLine.state, "done");
  assert.ok(activeLine.content.startsWith("w-155690 · "));
  assert.ok(!activeLine.content.includes("**"));

  const failed: NoticeRow = { ...active, status: "failed", text: "模型输出达到长度上限" };
  assert.equal(noticeWorkLine(failed, "zh-CN").state, "failed");

  const stopped: NoticeRow = { ...active, status: "stopped", text: "" };
  assert.equal(noticeWorkLine(stopped, "zh-CN").state, "cancelled");

  const ticket: NoticeRow = {
    ...base,
    source: "ticket",
    ticketId: "t-56" as NoticeRow["ticketId"],
    text: "工单状态更新",
  };
  assert.equal(noticeWorkLine(ticket, "zh-CN").type, "Ticket");

  const dispatch: DispatchStep = {
    kind: "dispatch",
    key: "d",
    entryId: 9,
    workerId: "w-77" as DispatchStep["workerId"],
    ticketId: "t-2" as DispatchStep["ticketId"],
    text: "给 w-77 的独立委派",
  };
  const dLine = dispatchWorkLine(dispatch);
  assert.equal(dLine.type, "Router → Worker");
  assert.equal(dLine.content, "w-77 · 给 w-77 的独立委派");

  assert.equal(plainSummary("- a **bold**\n- `code` text", 50), "a bold code text");
});

test("noticeWorkLine failed with empty body never leaves a trailing separator", () => {
  const failedEmpty: NoticeRow = {
    kind: "notice",
    key: "n-empty",
    entryId: 21,
    source: "worker",
    workerId: "w-9" as NoticeRow["workerId"],
    text: "",
    status: "failed",
  };
  const line = noticeWorkLine(failedEmpty, "zh-CN");
  assert.equal(line.state, "failed");
  assert.equal(line.content, "w-9 · 失败");
});

test("plainSummary strips heading markers and never cuts a surrogate pair in half", () => {
  assert.equal(plainSummary("## 结论\n> 请确认", 50), "结论 请确认");
  const emoji = plainSummary(`a${"🚀".repeat(40)}`, 20);
  assert.equal(Array.from(emoji).at(-1), "…");
  assert.equal(emoji.includes("�"), false);
  assert.ok(!/[\uD800-\uDFFF]/.test(emoji.replace(/[\uD83C-\uDBFF][\uDC00-\uDFFF]/g, "")));
});

test("workerMessageText falls back without duplicating dispatch text on empty prompt/message", () => {
  const baseStart = singleTool([
    entry(30, "pi.assistant", {
      role: "assistant",
      content: [call("ws", "worker", { action: "start", ticketId: "t-1", prompt: "" })],
    }),
    entry(31, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "ws",
      toolName: "worker",
      content: [text("Started")],
      isError: false,
      details: { workerId: "w-1" },
    }),
  ]);
  const startEmptyPrompt: ToolStep = {
    ...baseStart,
    dispatchNote: {
      kind: "dispatch",
      key: "d32",
      entryId: 32,
      workerId: "w-1" as DispatchStep["workerId"],
      ticketId: "t-1" as DispatchStep["ticketId"],
      text: "配对委派正文",
    },
  };
  assert.equal(workerMessageText(startEmptyPrompt), "配对委派正文");
  assert.equal(workerToolLine(startEmptyPrompt, "zh-CN").content, "w-1 · 配对委派正文");
});

test("workerIds falls back to matching dispatchNote IDs only, never receipt text or mismatched IDs", () => {
  const noDetails = singleTool([
    entry(40, "pi.assistant", {
      role: "assistant",
      content: [
        call("s-no-det", "worker", { action: "send", workerId: "w-1", message: "追问一下" }),
      ],
    }),
    entry(41, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "s-no-det",
      toolName: "worker",
      content: [text("Sent to Worker w-1 on t-999.")],
      isError: false,
    }),
  ]);
  assert.deepEqual(
    workerIds(noDetails),
    { workerId: "w-1" },
    "unpaired: never parse ticketId from receipt",
  );

  const note = {
    kind: "dispatch" as const,
    key: "d-42",
    entryId: 42,
    workerId: "w-1" as DispatchStep["workerId"],
    ticketId: "t-56" as DispatchStep["ticketId"],
    text: "追问一下",
  };
  const paired = { ...noDetails, dispatchNote: note };
  assert.deepEqual(workerIds(paired), { workerId: "w-1", ticketId: "t-56" });

  const mismatch = {
    ...noDetails,
    dispatchNote: { ...note, workerId: "w-other" as DispatchStep["workerId"] },
  };
  assert.deepEqual(
    workerIds(mismatch),
    { workerId: "w-1" },
    "workerId mismatch never guesses ticketId",
  );

  const startNoWorkerDetails = singleTool([
    entry(43, "pi.assistant", {
      role: "assistant",
      content: [call("st-nw", "worker", { action: "start", ticketId: "t-56", prompt: "开始" })],
    }),
    entry(44, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "st-nw",
      toolName: "worker",
      content: [text("Started Worker w-9 on t-56.")],
      isError: false,
    }),
  ]);
  assert.deepEqual(
    workerIds({ ...startNoWorkerDetails, dispatchNote: { ...note, text: "开始" } }),
    { workerId: "w-1", ticketId: "t-56" },
    "missing workerId with matching ticketId can use paired dispatch workerId",
  );
  assert.deepEqual(
    workerIds(startNoWorkerDetails),
    { ticketId: "t-56" },
    "unpaired start with ticketId only never guesses workerId from receipt",
  );
});

test("pairDispatches matches parallel sends to the same worker by exact text and FIFO without swapping bodies", () => {
  const steps = timeline(
    projectHistory([
      entry(50, "pi.assistant", {
        role: "assistant",
        content: [
          call("s1", "worker", { action: "send", workerId: "w-1", message: "第一条任务" }),
          call("s2", "worker", { action: "send", workerId: "w-1", message: "第二条任务" }),
        ],
      }),
      entry(51, "pi.toolResult", {
        role: "toolResult",
        toolCallId: "s1",
        toolName: "worker",
        content: [text("Sent to Worker w-1 on t-1.")],
        isError: false,
      }),
      entry(52, "pi.toolResult", {
        role: "toolResult",
        toolCallId: "s2",
        toolName: "worker",
        content: [text("Sent to Worker w-1 on t-1.")],
        isError: false,
      }),
      entry(53, "eevee.router-dispatch", undefined, {
        ticketId: "t-1",
        workerId: "w-1",
        text: "第一条任务",
        at: 5300,
      }),
      entry(54, "eevee.router-dispatch", undefined, {
        ticketId: "t-1",
        workerId: "w-1",
        text: "第二条任务",
        at: 5400,
      }),
    ]),
  ).flatMap((r) => (r.kind === "process" ? r.steps : []));

  const paired = pairDispatches(steps).filter((s): s is ToolStep => s.kind === "tool");
  assert.equal(paired.length, 2);
  assert.equal(
    paired[0]?.dispatchNote?.entryId,
    53,
    "first send pairs with first dispatch, not LIFO swap",
  );
  assert.equal(paired[1]?.dispatchNote?.entryId, 54, "second send pairs with second dispatch");
  assert.equal(workerIds(paired[0] as ToolStep).ticketId, "t-1");

  const reversedArrival = timeline(
    projectHistory([
      entry(60, "pi.assistant", {
        role: "assistant",
        content: [
          call("r1", "worker", { action: "send", workerId: "w-2", message: "甲" }),
          call("r2", "worker", { action: "send", workerId: "w-2", message: "乙" }),
        ],
      }),
      entry(61, "pi.toolResult", {
        role: "toolResult",
        toolCallId: "r1",
        toolName: "worker",
        content: [text("Sent")],
        isError: false,
      }),
      entry(62, "pi.toolResult", {
        role: "toolResult",
        toolCallId: "r2",
        toolName: "worker",
        content: [text("Sent")],
        isError: false,
      }),
      entry(63, "eevee.router-dispatch", undefined, {
        ticketId: "t-2",
        workerId: "w-2",
        text: "乙",
        at: 6300,
      }),
      entry(64, "eevee.router-dispatch", undefined, {
        ticketId: "t-2",
        workerId: "w-2",
        text: "甲",
        at: 6400,
      }),
    ]),
  ).flatMap((r) => (r.kind === "process" ? r.steps : []));
  const revPaired = pairDispatches(reversedArrival).filter((s): s is ToolStep => s.kind === "tool");
  assert.equal(
    revPaired[0]?.dispatchNote?.text,
    "甲",
    "exact text match preferred over completion order",
  );
  assert.equal(revPaired[1]?.dispatchNote?.text, "乙");
});

test("toolInputDetail omits only commands already visible in the header and keeps clipped, multiline, extra-arg, range and write inputs", () => {
  const bash = (args: Record<string, unknown>) =>
    singleTool([
      entry(1, "pi.assistant", {
        role: "assistant",
        content: [call("b", "bash", args)],
      }),
      entry(2, "pi.toolResult", {
        role: "toolResult",
        toolCallId: "b",
        toolName: "bash",
        content: [text("out")],
      }),
    ]);
  const detail = (step: ToolStep, headerClipped: boolean) =>
    toolInputDetail(step, {
      headerText: toolLineContent(step, "退出码"),
      headerClipped,
    });
  assert.equal(detail(bash({ command: "echo 043-hall-check" }), false), undefined);
  assert.equal(detail(bash({ command: "echo 043-hall-check" }), true), "echo 043-hall-check");
  assert.equal(
    toolInputDetail(bash({ command: "echo 043-hall-check" }), {
      headerText: "echo other",
      headerClipped: false,
    }),
    "echo 043-hall-check",
  );

  const longCommand = `node script.mjs --target ${"deep/".repeat(30)}archive.txt`;
  assert.equal(detail(bash({ command: longCommand }), true), longCommand);

  const multiline = "printf 'one\\n'\nprintf 'two\\n'";
  assert.equal(detail(bash({ command: multiline }), false), multiline);
  assert.equal(detail(bash({ command: "printf  'double'" }), false), "printf  'double'");

  const extraOnly = detail(
    bash({ command: "npm run check", timeout: 30, apiKey: "SECRET_KEY" }),
    false,
  );
  assert.ok(extraOnly);
  assert.ok(extraOnly.includes("30") && !extraOnly.includes("npm run check"));
  assert.ok(!extraOnly.includes("SECRET_KEY"));

  const clippedWithTimeout = detail(bash({ command: "npm run check", timeout: 30 }), true);
  assert.ok(clippedWithTimeout?.includes("npm run check") && clippedWithTimeout.includes("30"));

  const readRange = singleTool([
    entry(3, "pi.assistant", {
      role: "assistant",
      content: [
        call("r", "read", { path: "src/a.ts", offset: 120, limit: 40, apiKey: "SECRET_KEY" }),
      ],
    }),
    entry(4, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "r",
      toolName: "read",
      content: [text("body")],
    }),
  ]);
  const rangeDetail = detail(readRange, false);
  assert.ok(rangeDetail);
  assert.ok(rangeDetail.includes("120") && rangeDetail.includes("40"));
  assert.ok(!rangeDetail.includes("src/a.ts") && !rangeDetail.includes("SECRET_KEY"));

  const write = singleTool([
    entry(5, "pi.assistant", {
      role: "assistant",
      content: [call("w", "write", { path: "out.txt", content: "hello file" })],
    }),
    entry(6, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "w",
      toolName: "write",
      content: [text("ok")],
    }),
  ]);
  assert.equal(detail(write, false), "hello file");
});

test("summaryCoversBodyText requires the current header to show the exact plain text and never hides links, markdown or special whitespace", () => {
  assert.equal(summaryCoversBodyText("核对标题用词", "w-42 · 核对标题用词", false), true);
  assert.equal(summaryCoversBodyText("核对标题用词", "w-42 · 核对标题用词", true), false);
  assert.equal(summaryCoversBodyText("核对标题用词", "w-42 · 失败 · Worker closed", false), false);
  for (const special of [
    "核对 **标题** 用词",
    "第一行\n第二行",
    "核对  双空格",
    " 前导空格",
    "尾部空格 ",
    "见 eevee:file/src/a.ts#L2",
    "链接 https://example.com/spec",
    "引用 [原话](eevee:m-198947)",
  ]) {
    assert.equal(
      summaryCoversBodyText(special, `w-42 · ${plainSummary(special, 56)}`, false),
      false,
      special,
    );
  }
});

test("failed worker send header summarizes error, so short instruction body is never treated as duplicate", () => {
  const failed = singleTool([
    entry(81, "pi.assistant", {
      role: "assistant",
      content: [call("f1", "worker", { action: "send", workerId: "w-9", message: "核对标题用词" })],
    }),
    entry(82, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "f1",
      toolName: "worker",
      content: [text("Worker w-9 is closed.")],
      isError: true,
      details: { workerId: "w-9", ticketId: "t-56" },
    }),
  ]);
  const line = workerToolLine(failed, "zh-CN");
  assert.equal(toolItemState(failed), "failed");
  assert.equal(workerMessageText(failed), "核对标题用词");
  assert.equal(line.content.includes("核对标题用词"), false);
  assert.equal(summaryCoversBodyText(workerMessageText(failed), line.content, false), false);

  const ok = singleTool([
    entry(83, "pi.assistant", {
      role: "assistant",
      content: [call("f2", "worker", { action: "send", workerId: "w-9", message: "核对标题用词" })],
    }),
    entry(84, "pi.toolResult", {
      role: "toolResult",
      toolCallId: "f2",
      toolName: "worker",
      content: [text("Sent.")],
      isError: false,
      details: { workerId: "w-9", ticketId: "t-56" },
    }),
  ]);
  assert.equal(
    summaryCoversBodyText(workerMessageText(ok), workerToolLine(ok, "zh-CN").content, false),
    true,
  );
});
