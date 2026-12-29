import { type ProjectActivitySummary, type ProjectId, QuestionId } from "@eevee/protocol";
import type { ProjectRoute, RouteState } from "../route.ts";

type Summaries = Readonly<Record<string, ProjectActivitySummary>>;
export type Activity = {
  kind: "pending" | "failure" | "reply";
  projectId: ProjectId;
  questionId?: QuestionId;
  text?: string;
};

export function changes(before: Summaries, after: Summaries) {
  const events: Activity[] = [];
  for (const summary of Object.values(after)) {
    const { projectId, latestQuestion, pendingQuestionCount } = summary;
    const previous = before[projectId];
    if (!previous || previous === summary) continue;
    const asked =
      pendingQuestionCount > previous.pendingQuestionCount ||
      (latestQuestion &&
        previous.latestQuestion &&
        QuestionId.number(latestQuestion.id) > QuestionId.number(previous.latestQuestion.id));
    if (asked)
      events.push({
        kind: "pending",
        projectId,
        questionId: latestQuestion?.id,
        text: latestQuestion?.text,
      });
    if (summary.routerActivity === "failed" && previous.routerActivity !== "failed")
      events.push({ kind: "failure", projectId });
    if (!asked && (summary.lastRouterReplyAt ?? 0) > (previous.lastRouterReplyAt ?? 0))
      events.push({ kind: "reply", projectId, text: summary.lastRouterReply });
  }
  return events;
}

export function activityTarget(event: Activity, current: RouteState): ProjectRoute {
  const { projectId, questionId } = event;
  if (questionId && projectId === current.projectId) return { ...current, questionId };
  return { projectId, view: "board", panel: "chat", questionId };
}

export function channel(
  event: Activity,
  activeId: ProjectId | undefined,
  focused: boolean,
  enabled: string | null,
  permission?: NotificationPermission,
) {
  if (focused) return event.projectId !== activeId && event.kind !== "reply" ? "toast" : undefined;
  return enabled === "1" && permission === "granted" ? "notification" : undefined;
}
