import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolStep } from "../surfaces/chat/timeline.ts";
import {
  codeModeChildPresentation,
  codeModeModel,
  codeModeScriptDetails,
  codeModeScriptStatusLabel,
  codeModeSummary,
  codeModeTarget,
  filterCodeModeChildren,
  initialCodeModeTab,
  previewPlan,
  previewRowsClickable,
} from "./codemode.ts";

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Expected item at index ${index}`);
  return item;
}

function step(patch: Partial<ToolStep> = {}): ToolStep {
  return {
    kind: "tool",
    key: "tool:cm-1",
    entryId: 10,
    resultId: 11,
    callId: "cm-1",
    name: "codemode",
    args: { code: 'const a = await tools.read({ path: "a.ts" });\nreturn a;' },
    status: "done",
    ...patch,
  };
}

test("settled details.calls: childId `<callId>/c<id>`, order, subject path over cut args", () => {
  const s = step({
    details: {
      calls: [
        { id: 1, name: "read", args: '{"path":"src/a.ts"}', status: "ok", durationMs: 4 },
        {
          id: 2,
          name: "read",
          args: `${'{"path":"/full/path/that/was/cut.txt"'.slice(0, 197)}...`,
          status: "error",
          error: "ENOENT",
          subject: { path: "/full/path/that/was/cut.txt" },
        },
        {
          id: 3,
          name: "bash",
          args: '{"command":"npm test"}',
          status: "error",
          error: "Command exited with code 7",
        },
        { id: 4, name: "mcp__exa__search", args: '{"query":"eevee"}', status: "error" },
      ],
    },
  });
  const m = codeModeModel(s);
  assert.deepEqual(
    m.children.map((c) => c.childId),
    ["cm-1/c1", "cm-1/c2", "cm-1/c3", "cm-1/c4"],
  );
  assert.equal(at(m.children, 1).target, "/full/path/that/was/cut.txt");
  assert.equal(at(m.children, 2).target, "npm test");
  assert.equal(at(m.children, 3).target, "eevee");
  assert.equal(at(m.children, 3).error, undefined);
  assert.equal(m.errors, 3);
  assert.equal(m.scriptState, "done");
  const sum = codeModeSummary(s, "zh-CN");
  assert.ok(sum.startsWith("3 项报错"), sum);
  assert.ok(sum.includes("Read ×2"), sum);
});

test("nested open targets use args.ref and optional subject.ref fallback, never path of a path result", () => {
  const settled = codeModeModel(
    step({
      details: {
        calls: [
          { id: 1, name: "open", args: '{"ref":"eevee:ws-2/src/a.ts","as":"path"}', status: "ok" },
          {
            id: 2,
            name: "open",
            args: '{"ref":"eevee:work/long-cut...',
            status: "running",
            subject: { ref: "eevee:work/full.md", path: "/tmp/work" },
          },
          {
            id: 3,
            name: "open",
            args: '{"ref":"eevee:work/args-first.md"}',
            status: "ok",
            subject: { path: "/tmp/should-not-win" },
          },
        ],
      },
    }),
  );
  assert.deepEqual(
    settled.children.map((child) => child.target),
    ["eevee:ws-2/src/a.ts", "eevee:work/full.md", "eevee:work/args-first.md"],
  );
  const live = codeModeModel(
    step({
      status: "running",
      resultId: undefined,
      nested: [
        {
          callId: "cm-1/live1",
          parentCallId: "cm-1",
          name: "open",
          status: "running",
          arguments: { ref: "eevee:work/live.md", as: "path" },
        },
      ],
    }),
  );
  assert.equal(live.children[0]?.target, "eevee:work/live.md");
});

test("codeModeTarget never exposes argsText or secrets from cut or MCP args", () => {
  const secret = "TOP_SECRET_THOUGHT_OR_TOKEN_SENTINEL";
  const cut = `{"thinking":"${secret}","token":"${secret}"`;
  const longCut = `${JSON.stringify({ path: "x".repeat(250), thinking: secret }).slice(0, 197)}...`;
  const s = step({
    details: {
      calls: [
        {
          id: 1,
          name: "mcp__x__tool",
          args: JSON.stringify({ token: secret, path: "/safe/p.ts" }),
          status: "ok",
        },
        {
          id: 2,
          name: "mcp__x__tool",
          args: JSON.stringify({ token: secret, hidden: "abc" }),
          status: "ok",
        },
        { id: 3, name: "read", args: cut, status: "unfinished" },
        { id: 4, name: "bash", args: longCut, status: "error", error: "cut error" },
      ],
    },
  });
  const m = codeModeModel(s);
  assert.equal(at(m.children, 0).target, "/safe/p.ts");
  for (const child of m.children) {
    const t = codeModeTarget(child, "zh-CN");
    assert.ok(!t.includes(secret), `target leaked secret: ${t}`);
  }
  assert.equal(codeModeTarget(at(m.children, 1), "zh-CN"), "已完成");
  assert.equal(codeModeTarget(at(m.children, 2), "zh-CN"), "未返回结果");
  assert.equal(codeModeTarget(at(m.children, 3), "zh-CN"), "失败");
  const p = codeModeChildPresentation(at(m.children, 2), "zh-CN");
  assert.equal(p.argsPreview, undefined);
  assert.equal(p.argsNote, "仅保留了参数预览");
});

test("MCP error child without error text has no invented error text or background note", () => {
  const s = step({
    details: {
      calls: [{ id: 1, name: "mcp__a__b", args: '{"url":"https://x"}', status: "error" }],
    },
  });
  const m = codeModeModel(s);
  const c = at(m.children, 0);
  const p = codeModeChildPresentation(c, "zh-CN");
  assert.equal(p.statusLabel, "失败");
  assert.equal(p.errorText, undefined);
  assert.equal("errorNote" in p, false);
  assert.equal(p.resultNote, "子调用输出未记录");
  assert.equal("resultText" in p, false);
  assert.equal("relationNote" in p, false);
});

test("live NestedToolSlot normalization uses callId, summary.isError, filters grandchildren", () => {
  const s = step({
    resultId: undefined,
    status: "running",
    details: undefined,
    nested: [
      {
        callId: "cm-1/c1",
        parentCallId: "cm-1",
        name: "read",
        status: "done",
        arguments: { path: "a" },
        summary: { isError: false, durationMs: 4 },
      },
      {
        callId: "cm-1/c2",
        parentCallId: "cm-1",
        name: "bash",
        status: "running",
        arguments: { command: "npm test" },
        output: "tail",
      },
      { callId: "cm-1/c3", parentCallId: "cm-1", name: "grep", status: "sleeping", arguments: {} },
      { callId: "cm-1/c4", parentCallId: "cm-1", name: "find", status: "done", arguments: {} },
      {
        callId: "cm-1/c1/c1",
        parentCallId: "cm-1/c1",
        name: "read",
        status: "running",
        arguments: { path: "inner" },
      },
      {
        callId: "cm-1/c6",
        parentCallId: "cm-1",
        name: "mcp__a__b",
        status: "done",
        arguments: {},
        summary: { isError: true, error: "boom" },
      },
    ],
  });
  const m = codeModeModel(s);
  assert.equal(m.childrenKnown, true);
  assert.equal(m.totalCount, 5);
  assert.deepEqual(
    m.children.map((c) => c.status),
    ["ok", "running", "waiting", "unfinished", "error"],
  );
  assert.equal(at(m.children, 4).childId, "cm-1/c6");
  assert.equal(codeModeTarget(at(m.children, 1), "zh-CN"), "npm test");
  assert.equal(
    codeModeSummary(s, "zh-CN"),
    "1 项报错 · Read ×1 · Bash ×1 · Grep ×1 · Find ×1 · mcp__a__b ×1",
  );
});

test("missing details after outer abort: children unknown, never 0; nested complete:false [] not 0", () => {
  const s = step({
    status: "failed",
    details: undefined,
    diagnostics: [{ severity: "error", code: "aborted", message: "Tool codemode was aborted" }],
    output: [{ type: "text", text: "<harness>\n[error] Tool codemode was aborted\n</harness>" }],
  });
  const m = codeModeModel(s);
  assert.equal(m.childrenKnown, false);
  assert.equal(m.scriptState, "cancelled");
  assert.equal(codeModeSummary(s, "zh-CN"), "未记录子调用");
  assert.doesNotMatch(codeModeSummary(s, "zh-CN"), /0|已停止|超时/);

  const cfalse = step({
    status: "failed",
    details: undefined,
    nested: { complete: false, calls: [] },
  });
  assert.equal(codeModeModel(cfalse).childrenKnown, false);
  assert.equal(codeModeSummary(cfalse, "zh-CN"), "未记录子调用");

  const emptyLive = step({
    resultId: undefined,
    status: "running",
    details: undefined,
    nested: [],
  });
  assert.equal(codeModeModel(emptyLive).childrenKnown, true);
  assert.equal(codeModeSummary(emptyLive, "zh-CN"), "执行中");
});

test("successful script printing 'Tool codemode was aborted' is NOT marked aborted", () => {
  const s = step({
    status: "done",
    details: { calls: [{ id: 1, name: "read", args: '{"path":"a.ts"}', status: "ok" }] },
    output: [
      { type: "text", text: "Output:\n\nTool codemode was aborted — this is just a log line" },
    ],
  });
  assert.equal(codeModeModel(s).scriptState, "done");
  assert.equal(
    codeModeModel(
      step({
        status: "done",
        details: { calls: [] },
        output: [{ type: "text", text: "Tool codemode was aborted" }],
      }),
    ).scriptState,
    "done",
  );
  assert.ok(codeModeScriptDetails(s).scriptOutput.includes("Tool codemode was aborted"));
});

test("zero-call settled script vs failed script summary stays short", () => {
  const ok = step({ details: { calls: [] } });
  assert.equal(codeModeSummary(ok, "zh-CN"), "0 次子项调用");
  assert.equal(codeModeSummary(ok, "en"), "0 tool calls");
  const fail = step({
    status: "failed",
    details: { calls: [] },
    output: [
      {
        type: "text",
        text: "Script failed\nOutput:\n\nScript error:\nReferenceError: formatDigest is not defined\n    at codemode.js:2:1",
      },
    ],
  });
  assert.equal(codeModeSummary(fail, "zh-CN"), "脚本失败");
  assert.equal(codeModeSummary(fail, "en"), "Script failed");
  assert.equal(
    codeModeScriptDetails(fail).scriptErrorFirstLine,
    "ReferenceError: formatDigest is not defined",
  );
});

test("live running non-contiguous calls summarize in first-seen type order", () => {
  const s = step({
    resultId: undefined,
    status: "running",
    details: undefined,
    nested: [
      {
        callId: "cm-1/c1",
        parentCallId: "cm-1",
        name: "bash",
        status: "running",
        arguments: { command: "b1" },
      },
      {
        callId: "cm-1/c2",
        parentCallId: "cm-1",
        name: "read",
        status: "done",
        arguments: { path: "a" },
        summary: { isError: false },
      },
      { callId: "cm-1/c3", parentCallId: "cm-1", name: "bash", status: "pending", arguments: {} },
    ],
  });
  assert.equal(codeModeSummary(s, "zh-CN"), "Bash ×2 · Read ×1");
});

test("cancelled child under done script keeps cancelled independent", () => {
  const s = step({
    details: {
      calls: [
        { id: 1, name: "read", args: '{"path":"ok.ts"}', status: "ok" },
        { id: 2, name: "bash", args: '{"command":"sleep 30"}', status: "cancelled" },
      ],
    },
  });
  const m = codeModeModel(s);
  assert.equal(m.scriptState, "done");
  assert.equal(m.cancelled, 1);
  const sum = codeModeSummary(s, "zh-CN");
  assert.ok(sum.includes("1 项已取消"), sum);
  assert.doesNotMatch(sum, /报错/);
  const cp = codeModeChildPresentation(at(m.children, 1), "zh-CN");
  assert.equal(cp.statusLabel, "已取消");
  assert.equal(cp.resultNote, "子调用输出未记录");
});

test("NestedToolCalls record fallback (settled, details missing): complete:false non-empty", () => {
  const s = step({
    details: undefined,
    nested: {
      complete: false,
      calls: [
        { id: "cm-1/c9", name: "bash", status: "unfinished", argumentsBytes: 12000 },
        { id: "cm-1/c10", name: "read", status: "ok", arguments: { path: "ok.ts" } },
      ],
    },
  });
  const m = codeModeModel(s);
  assert.equal(m.childrenKnown, true);
  assert.equal(m.totalCount, 2);
  assert.equal(at(m.children, 0).status, "unfinished");
  assert.equal(at(m.children, 0).argsState, "missing");
  const p = codeModeChildPresentation(at(m.children, 0), "zh-CN");
  assert.equal(p.statusLabel, "未返回结果");
  assert.equal(p.argsNote, "参数未记录");
});

test("previewPlan: at most 6 in original order, hidden anomalies & firstHiddenIssueId", () => {
  const calls = Array.from({ length: 28 }, (_, i) => ({
    id: i + 1,
    name: "read",
    args: `{"path":"f${i + 1}.ts"}`,
    status: i === 21 || i === 25 ? "error" : "ok",
  }));
  const plan = previewPlan(codeModeModel(step({ details: { calls } })), 6);
  assert.equal(plan.visible.length, 6);
  assert.equal(plan.hiddenCount, 22);
  assert.equal(plan.hiddenIssuesCount, 2);
  assert.equal(plan.shownIssuesCount, 0);
  assert.equal(plan.firstIssueId, "cm-1/c22");
  assert.equal(plan.firstHiddenIssueId, "cm-1/c22");

  const mk = (id: number, name: string, status: string) => ({ id, name, args: "{}", status });
  const mixed = previewPlan(
    codeModeModel(
      step({
        details: {
          calls: [
            mk(1, "read", "ok"),
            mk(2, "bash", "error"),
            ...Array.from({ length: 10 }, (_, i) => mk(3 + i, "read", "ok")),
            mk(20, "bash", "error"),
          ],
        },
      }),
    ),
  );
  assert.equal(mixed.shownIssuesCount, 1);
  assert.equal(mixed.hiddenIssuesCount, 1);
  assert.equal(mixed.firstHiddenIssueId, "cm-1/c20");
});

test("codeModeScriptDetails strips harness/thinking, keeps real text & diagnostics", () => {
  const s = step({
    status: "failed",
    details: { calls: [], fullOutputPath: "/tmp/out.log" },
    diagnostics: [
      { severity: "warn", code: "truncated", message: "Output truncated: 5 lines dropped" },
      { severity: "error", code: "aborted", message: "Tool codemode was aborted" },
    ],
    output: [
      { type: "thinking", thinking: "PRIVATE_THOUGHT_SENTINEL", signature: "sig-123" },
      { type: "text", text: "Script failed\nWall time 0.1s\nOutput:\n\npartial print" },
      { type: "text", text: "Script error:\nError: boom\n    at <anonymous> (codemode.js:4:1)" },
      { type: "text", text: "<harness>\nTool calls made before the failure: 1\n</harness>" },
    ],
  });
  const det = codeModeScriptDetails(s);
  assert.doesNotMatch(det.scriptOutput, /PRIVATE_THOUGHT_SENTINEL|sig-123|<harness>/);
  assert.match(det.scriptOutput, /partial print/);
  assert.match(det.scriptOutput, /Error: boom/);
  assert.equal(det.scriptErrorFirstLine, "Error: boom");
  assert.deepEqual(det.scriptDiagnostics, ["Output truncated: 5 lines dropped"]);
  assert.equal(det.fullOutputPath, "/tmp/out.log");
});

test("child presentation strips thinking blocks & signature and keeps original keys", () => {
  const m = codeModeModel(
    step({
      resultId: undefined,
      status: "running",
      details: undefined,
      nested: [
        {
          callId: "cm-1/c1",
          parentCallId: "cm-1",
          name: "customTool",
          status: "running",
          arguments: {
            path: "a.ts",
            thinkingLevel: "medium",
            thinking: [{ type: "thinking", thinking: "secret thought", signature: "sig-secret" }],
            signature: "bare-signature-sentinel",
          },
        },
      ],
    }),
  );
  const p = codeModeChildPresentation(at(m.children, 0), "zh-CN");
  assert.ok(p.argsPreview?.includes("thinkingLevel"));
  assert.ok(p.argsPreview?.includes('"medium"'));
  assert.ok(!p.argsPreview?.includes("secret thought"));
  assert.ok(!p.argsPreview?.includes("sig-secret"));
  assert.ok(!p.argsPreview?.includes("bare-signature-sentinel"));
});

test("previewRowsClickable only for recorded child lists; missing result status never implies running", () => {
  const live = codeModeModel(
    step({
      resultId: undefined,
      status: "running",
      details: undefined,
      nested: [
        {
          callId: "cm-1/c1",
          parentCallId: "cm-1",
          name: "read",
          status: "running",
          arguments: { path: "a.ts" },
        },
      ],
    }),
  );
  assert.equal(live.sourceKind, "live");
  assert.equal(previewRowsClickable(live), false);
  const settled = codeModeModel(step({ details: { calls: [] } }));
  assert.equal(settled.sourceKind, "settled");
  assert.equal(previewRowsClickable(settled), true);
  const unpaired = codeModeModel(
    step({ resultId: undefined, status: "unpaired", details: undefined, nested: undefined }),
  );
  assert.equal(unpaired.sourceKind, "unavailable");
  assert.equal(unpaired.childrenKnown, false);
  assert.equal(
    codeModeSummary(step({ resultId: undefined, status: "unpaired", details: undefined }), "zh-CN"),
    "未记录子调用",
  );
});

test("codeModeScriptStatusLabel, filterCodeModeChildren, initialCodeModeTab", () => {
  const m = codeModeModel(
    step({
      details: {
        calls: [
          { id: 1, name: "read", args: "{}", status: "ok" },
          { id: 2, name: "bash", args: "{}", status: "error", error: "ENOENT" },
          { id: 3, name: "grep", args: "{}", status: "cancelled" },
        ],
      },
    }),
  );
  assert.equal(codeModeScriptStatusLabel(m, "zh-CN"), "脚本已完成");
  assert.equal(codeModeScriptStatusLabel(m, "en"), "Script completed");
  assert.deepEqual(
    filterCodeModeChildren(m, true).map((c) => c.childId),
    ["cm-1/c2", "cm-1/c3"],
  );
  assert.equal(filterCodeModeChildren(m, false).length, 3);

  assert.equal(initialCodeModeTab(m, undefined, true), "children");
  assert.equal(initialCodeModeTab(m, "cm-1/c2", true), "children");
  assert.equal(initialCodeModeTab(m, "cm-1/c999", true), "children");

  const zero = codeModeModel(step({ details: { calls: [] } }));
  assert.equal(initialCodeModeTab(zero, undefined, true), "output");
  assert.equal(initialCodeModeTab(zero, undefined, false), "code");

  const unknown = codeModeModel(step({ details: undefined, status: "failed" }));
  assert.equal(initialCodeModeTab(unknown, undefined, true), "children");
});
