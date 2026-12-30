import {
  Check,
  CircleDashed,
  CircleMinus,
  CircleQuestionMark,
  CircleX,
  LoaderCircle,
  TriangleAlert,
} from "lucide-react";
import { type Locale, useLocale } from "../i18n.ts";
import { DisclosureArrow } from "./DisclosureArrow.tsx";
import "./ToolLine.css";

export type ToolLineState =
  "waiting" | "running" | "done" | "warning" | "failed" | "cancelled" | "question";

export type ToolLineProps = {
  state: ToolLineState;
  type: string;
  content: string;
  onClick?: () => void;
  expanded?: boolean;
  mono?: boolean;
  className?: string;
  label?: string;
};

const statusText: Record<ToolLineState, Record<Locale, string>> = {
  done: { "zh-CN": "已完成", en: "Completed" },
  running: { "zh-CN": "执行中", en: "Running" },
  waiting: { "zh-CN": "等待中", en: "Waiting" },
  warning: { "zh-CN": "需留意", en: "Needs attention" },
  failed: { "zh-CN": "失败", en: "Failed" },
  cancelled: { "zh-CN": "已中止", en: "Stopped" },
  question: { "zh-CN": "待回答", en: "Question" },
};

function StatusGlyph({ state }: { state: ToolLineState }) {
  switch (state) {
    case "done":
      return <Check size={14} strokeWidth={2} aria-hidden="true" />;
    case "running":
      return <LoaderCircle size={14} strokeWidth={2.1} className="ui-spinner" aria-hidden="true" />;
    case "waiting":
      return <CircleDashed size={14} strokeWidth={1.8} aria-hidden="true" />;
    case "warning":
      return <TriangleAlert size={14} strokeWidth={1.9} aria-hidden="true" />;
    case "failed":
      return <CircleX size={14} strokeWidth={2} aria-hidden="true" />;
    case "cancelled":
      return <CircleMinus size={14} strokeWidth={1.8} aria-hidden="true" />;
    case "question":
      return <CircleQuestionMark size={14} strokeWidth={2} aria-hidden="true" />;
  }
}

export function ToolLineStatus({ state }: { state: ToolLineState }) {
  const locale = useLocale();
  return (
    <span className={`tl-status tl-st-${state}`}>
      <StatusGlyph state={state} />
      <span className="tl-sr">{statusText[state][locale]}</span>
    </span>
  );
}

export function ToolLine({
  state,
  type,
  content,
  onClick,
  expanded,
  mono = true,
  className = "",
  label,
}: ToolLineProps) {
  const cls = `tl${className ? ` ${className}` : ""}`;
  const pathLike = mono && !/\s/.test(content) && /[/\\]/.test(content);
  const inner = (
    <>
      <ToolLineStatus state={state} />
      <span className="tl-type">{type}</span>
      <span
        className={`tl-content${mono ? "" : " tl-content-ui"}${pathLike ? " tl-content-path" : ""}`}
        title={content.length > 40 ? content : undefined}
      >
        {content}
      </span>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        className={cls}
        data-state={state}
        aria-expanded={expanded}
        aria-busy={state === "running" || undefined}
        aria-label={label}
        onClick={() => onClick()}
      >
        {expanded !== undefined && <DisclosureArrow />}
        {inner}
      </button>
    );
  }
  return (
    <div className={cls} data-state={state} role={state === "running" ? "status" : undefined}>
      {inner}
    </div>
  );
}
