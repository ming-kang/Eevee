import type { LiveState } from "@eevee/protocol";
import type { Locale } from "../../i18n.ts";

export type SpiritStatusKind =
  | "connecting"
  | "offline"
  | "compacting"
  | "retrying"
  | "collaborating"
  | "reading"
  | "working"
  | "replying";

export const spiritCopy: Record<SpiritStatusKind, Record<Locale, string>> = {
  connecting: { "zh-CN": "连接中", en: "Connecting" },
  offline: { "zh-CN": "连接中断", en: "Disconnected" },
  compacting: { "zh-CN": "正在整理上下文", en: "Compacting context" },
  retrying: { "zh-CN": "即将自动重试", en: "Retrying automatically" },
  collaborating: { "zh-CN": "正在与 Worker 协作", en: "Working with Workers" },
  reading: { "zh-CN": "正在读文件", en: "Reading files" },
  working: { "zh-CN": "正在执行", en: "Running tools" },
  replying: { "zh-CN": "正在回复", en: "Replying" },
};

const collabTools = new Set(["worker", "delegate"]);
const readTools = new Set(["read", "grep", "glob", "find", "ls"]);

function isContentOpen(slot: { name: string }): boolean {
  if (slot.name !== "open") return false;
  const args = "arguments" in slot ? slot.arguments : undefined;
  return typeof args === "object" && args !== null && "as" in args && args.as === "content";
}

export function spiritStatusOf(
  live: LiveState | undefined,
  connection: string,
): SpiritStatusKind | undefined {
  if (connection === "connecting") return "connecting";
  if (connection !== "open") return "offline";
  if (live?.compactions?.some((item) => item.blocking || item.trigger === "manual"))
    return "compacting";
  if (live?.generation?.retry) return "retrying";
  const active = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].filter(
    (slot) => slot.status !== "done",
  );
  if (active.length) {
    if (active.some((slot) => collabTools.has(slot.name))) return "collaborating";
    if (active.some((slot) => readTools.has(slot.name) || isContentOpen(slot))) return "reading";
    return "working";
  }
  if (live?.run) return "replying";
  return undefined;
}

export function spiritLabel(kind: SpiritStatusKind, locale: Locale): string {
  return spiritCopy[kind][locale];
}

export function spiritToneOf(kind: SpiritStatusKind): "danger" | "muted" {
  return kind === "offline" || kind === "retrying" ? "danger" : "muted";
}
