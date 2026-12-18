import type { ProjectActivitySummary, ProjectId } from "@eevee/protocol";
import type { ProjectSummariesStreamEvent } from "@eevee/protocol/client";

export type ProjectActivity = Readonly<Record<string, ProjectActivitySummary>>;

export function updateProjectActivity(
  current: ProjectActivity,
  event: ProjectSummariesStreamEvent,
): ProjectActivity {
  if (event.type === "snapshot") return event.summaries;
  if (event.type === "summary") return { ...current, [event.projectId]: event.summary };
  if (event.type === "removed") {
    const next = { ...current };
    delete next[event.projectId];
    return next;
  }
  return current;
}

export function hasOtherPendingQuestions(
  activity: ProjectActivity,
  projects: readonly { id: ProjectId }[],
  activeId: ProjectId,
) {
  return projects.some(
    ({ id }) => id !== activeId && (activity[id]?.pendingQuestionCount ?? 0) > 0,
  );
}
