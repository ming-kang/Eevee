import type { ProjectActivitySummary, ProjectId } from "@eevee/protocol";
import type { ProjectSummariesStreamEvent } from "@eevee/protocol/client";
import type { LocaleKey } from "./i18n-core.ts";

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

export type OtherProjectsAttention = {
  readonly tone: "question" | "stuck";
  readonly labels: readonly LocaleKey[];
};

export function otherProjectsAttention(
  activity: ProjectActivity,
  projects: readonly { id: ProjectId }[],
  activeId: ProjectId,
): OtherProjectsAttention | undefined {
  const others = projects.flatMap(({ id }) => (id === activeId ? [] : (activity[id] ?? [])));
  const asked = others.some(({ pendingQuestionCount }) => pendingQuestionCount > 0);
  const stuck = others.some(({ stuckTicketCount }) => stuckTicketCount > 0);
  if (!asked && !stuck) return undefined;
  const labels: LocaleKey[] = [];
  if (asked) labels.push("Pending question in another project");
  if (stuck) labels.push("Failed or blocked ticket in another project");
  return { tone: asked ? "question" : "stuck", labels };
}

export function needsAttention(summary: ProjectActivitySummary | undefined) {
  return !!summary && summary.pendingQuestionCount + summary.stuckTicketCount > 0;
}

export function byAttention<T extends { readonly id: ProjectId }>(
  projects: readonly T[],
  activity: ProjectActivity,
): T[] {
  return [
    ...projects.filter(({ id }) => needsAttention(activity[id])),
    ...projects.filter(({ id }) => !needsAttention(activity[id])),
  ];
}
