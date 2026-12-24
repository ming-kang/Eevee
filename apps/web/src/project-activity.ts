import type { ProjectActivitySummary, ProjectId } from "@eevee/protocol";
import type { ProjectSummariesStreamEvent } from "@eevee/protocol/client";
import type { LocaleKey } from "./i18n-core.ts";
import { hasUnreadReply, type ReplyReads } from "./reply-reads.ts";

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
  readonly tone: "question" | "blocked" | "reply";
  readonly labels: readonly LocaleKey[];
};

export function otherProjectsAttention(
  activity: ProjectActivity,
  projects: readonly { id: ProjectId }[],
  activeId: ProjectId,
  reads: ReplyReads,
): OtherProjectsAttention | undefined {
  const others = projects.flatMap(({ id }) => (id === activeId ? [] : (activity[id] ?? [])));
  const asked = others.some(({ pendingQuestionCount }) => pendingQuestionCount > 0);
  const blocked = others.some(({ blockedTicketCount }) => blockedTicketCount > 0);
  const replied = others.some((summary) => hasUnreadReply(summary, reads));
  if (!asked && !blocked && !replied) return undefined;
  const labels: LocaleKey[] = [];
  if (asked) labels.push("Pending question in another project");
  if (blocked) labels.push("Blocked ticket in another project");
  if (replied) labels.push("New reply in another project");
  return { tone: asked ? "question" : blocked ? "blocked" : "reply", labels };
}

export function needsAttention(summary: ProjectActivitySummary | undefined) {
  return !!summary && summary.pendingQuestionCount + summary.blockedTicketCount > 0;
}

export function byAttention<T extends { readonly id: ProjectId }>(
  projects: readonly T[],
  activity: ProjectActivity,
  reads: ReplyReads,
): T[] {
  const rank = ({ id }: T) =>
    needsAttention(activity[id]) ? 0 : hasUnreadReply(activity[id], reads) ? 1 : 2;
  return projects.toSorted((left, right) => rank(left) - rank(right));
}
