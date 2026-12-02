import type { ParsedConversationLive } from "@eevee/protocol";
import { t } from "../../lib/i18n.ts";
import { toolActivity } from "../../lib/transcript.ts";

export type ActivityDotsPose = "thinking" | "searching" | "running" | "writing" | "waiting";

export type LiveActivityInfo = {
  readonly pose: ActivityDotsPose;
  readonly label: string;
};

export function poseForToolName(name: string): ActivityDotsPose {
  const kind = toolActivity(name);
  switch (kind) {
    case "read":
    case "search":
    case "memory":
      return "searching";
    case "edit":
      return "writing";
    case "commands":
    case "scripts":
      return "running";
    default:
      return "running";
  }
}

export function deriveLiveActivity(live: ParsedConversationLive): LiveActivityInfo {
  if (live.compacting) {
    return { pose: "thinking", label: t("transcript.compacting") };
  }
  if (live.retryError) {
    return { pose: "waiting", label: t("transcript.retrying", { error: live.retryError }) };
  }

  const runningTool =
    live.activeTools.find((slot) => slot.status === "running") ??
    live.activeTools.find((slot) => slot.status === "pending") ??
    live.partialToolCalls[live.partialToolCalls.length - 1];

  if (runningTool) {
    const pose = poseForToolName(runningTool.name);
    const label =
      pose === "searching"
        ? t("transcript.activity.status.searching")
        : pose === "writing"
          ? t("transcript.activity.status.writing")
          : t("transcript.activity.status.runningTool", { name: runningTool.name });
    return { pose, label };
  }

  if (live.activeTools.some((slot) => slot.status === "waiting" || slot.status === "sleeping")) {
    return { pose: "waiting", label: t("transcript.activity.status.waiting") };
  }

  if (live.partialText.trim().length > 0) {
    return { pose: "writing", label: t("transcript.activity.status.writing") };
  }

  if (live.partialThinking.trim().length > 0) {
    return { pose: "thinking", label: t("transcript.thinking.live") };
  }

  return { pose: "thinking", label: t("transcript.running") };
}
