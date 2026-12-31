import type { Locale } from "../i18n.ts";
import { toolName } from "../lib/tool-name.ts";
import type { ToolLineState } from "../ui/ToolLine.tsx";
import {
  type CodeModeChild,
  type CodeModeChildStatus,
  type CodeModeScriptState,
  type CodeModeStepInput,
  codeModeChildSource,
  codeModeScriptState,
  sourceChildStatus,
} from "./codemode-model.ts";

const CHILD_STATUS_TEXT: Record<Locale, Record<CodeModeChildStatus, string>> = {
  "zh-CN": {
    ok: "已完成",
    error: "失败",
    cancelled: "已取消",
    running: "执行中",
    waiting: "等待中",
    unfinished: "未返回结果",
  },
  en: {
    ok: "Completed",
    error: "Failed",
    cancelled: "Cancelled",
    running: "Running",
    waiting: "Waiting",
    unfinished: "No result",
  },
};

const SCRIPT_STATUS_TEXT: Record<Locale, Record<CodeModeScriptState, string>> = {
  "zh-CN": {
    done: "脚本已完成",
    failed: "脚本失败",
    cancelled: "脚本已中止",
    running: "脚本执行中",
    waiting: "脚本等待中",
  },
  en: {
    done: "Script completed",
    failed: "Script failed",
    cancelled: "Script stopped",
    running: "Script running",
    waiting: "Script waiting",
  },
};

const TOOL_LINE_STATE: Record<CodeModeChildStatus, ToolLineState> = {
  ok: "done",
  error: "failed",
  cancelled: "cancelled",
  running: "running",
  waiting: "waiting",
  unfinished: "warning",
};

export function statusLabel(status: CodeModeChildStatus, locale: Locale): string {
  return CHILD_STATUS_TEXT[locale][status];
}

export function codeModeTarget(child: CodeModeChild, locale: Locale): string {
  return child.target || statusLabel(child.status, locale);
}

export function childToolLineState(status: CodeModeChildStatus): ToolLineState {
  return TOOL_LINE_STATE[status];
}

export function codeModeScriptStatusLabel(
  model: { readonly scriptState: CodeModeScriptState },
  locale: Locale,
): string {
  return SCRIPT_STATUS_TEXT[locale][model.scriptState];
}

export function codeModeSummary(step: CodeModeStepInput, locale: Locale): string {
  const source = codeModeChildSource(step);
  const zh = locale === "zh-CN";
  if (source.kind === "unknown") return zh ? "未记录子调用" : "No child calls recorded";

  const scriptState = codeModeScriptState(step);
  const counts = new Map<string, number>();
  let errors = 0;
  let cancelled = 0;
  let unfinished = 0;
  for (const item of source.items) {
    const status = sourceChildStatus(item, source.kind);
    const name = typeof item.name === "string" && item.name ? item.name : "Tool";
    const type = toolName(name, locale);
    counts.set(type, (counts.get(type) ?? 0) + 1);
    if (status === "error") errors += 1;
    else if (status === "cancelled") cancelled += 1;
    else if (status === "unfinished") unfinished += 1;
  }
  const typeText = [...counts].map(([type, count]) => `${type} ×${count}`).join(" · ");

  if (scriptState === "failed") return zh ? "脚本失败" : "Script failed";
  if (scriptState === "cancelled") return zh ? "脚本已中止" : "Script stopped";
  if (scriptState === "running" || scriptState === "waiting") {
    if (!typeText) {
      if (scriptState === "waiting") return zh ? "等待中" : "Waiting";
      return zh ? "执行中" : "Running";
    }
    return errors > 0 ? `${errors} ${zh ? "项报错" : "failed"} · ${typeText}` : typeText;
  }
  if (source.items.length === 0) return zh ? "0 次子项调用" : "0 tool calls";

  const notes: string[] = [];
  if (errors > 0) notes.push(`${errors} ${zh ? "项报错" : "failed"}`);
  if (cancelled > 0) notes.push(`${cancelled} ${zh ? "项已取消" : "cancelled"}`);
  if (unfinished > 0) notes.push(`${unfinished} ${zh ? "项未返回结果" : "unfinished"}`);
  return [...notes, typeText].filter(Boolean).join(" · ");
}
