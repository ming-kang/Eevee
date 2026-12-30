import type { AgentRef, BackgroundTaskId, BackgroundTaskRecord, ProjectId } from "@eevee/protocol";
import type { Locale } from "../../i18n.ts";
import { formatHash, type ProjectRoute } from "../../route.ts";
import { clockDuration } from "./task-view.ts";

export function taskTarget(
  projectId: ProjectId,
  owner: AgentRef | undefined,
  taskId?: BackgroundTaskId,
): ProjectRoute {
  return {
    projectId,
    view: "tasks",
    taskId,
    ...(owner?.kind === "worker" && { ticketId: owner.ticketId, workerId: owner.workerId }),
  };
}

export function logAnnotation(
  projectId: ProjectId,
  owner: AgentRef,
  id: BackgroundTaskId,
  selected: string,
) {
  if (!selected.trim()) return;
  const text = `[${id}](${formatHash(taskTarget(projectId, owner, id))})\n${selected}`;
  if (text.length <= 4000) return { excerpt: text };
  const prefix = text.slice(0, 3998);
  return { excerpt: `${prefix.isWellFormed() ? prefix : prefix.slice(0, -1)}\n…` };
}

export function timeTaken(
  task: Pick<BackgroundTaskRecord, "startedAt" | "endedAt">,
  locale: Locale,
) {
  if (task.endedAt === undefined || task.endedAt < task.startedAt) return;
  const ms = task.endedAt - task.startedAt;
  if (ms < 1000) return `${Math.round(ms)} ${locale === "en" ? "ms" : "毫秒"}`;
  if (ms < 60_000) return `${Number((ms / 1000).toFixed(1))} ${locale === "en" ? "s" : "秒"}`;
  return clockDuration(ms);
}

type OutputPart = { offset: number; text: string; href?: string; error?: boolean };

export function outputParts(text: string) {
  const parts: OutputPart[] = [];
  let offset = 0;
  for (const match of text.matchAll(
    /https?:\/\/[^\s"'`<>]+|^(?:error|fatal|exception):[^\n]*/gim,
  )) {
    if (parts.length >= 512) break;
    const error = !/^https?:/i.test(match[0]);
    const raw = error ? match[0] : match[0].replace(/[).,;:!?\]}]+$/, "");
    const url = error ? null : URL.parse(raw);
    if (!error && (!url || url.username || url.password)) continue;
    if (url && (url.hostname === "0.0.0.0" || url.hostname === "[::]")) url.hostname = "localhost";
    if (offset < match.index) parts.push({ offset, text: text.slice(offset, match.index) });
    parts.push({ offset: match.index, text: raw, href: url?.href, error });
    offset = match.index + raw.length;
  }
  if (offset < text.length) parts.push({ offset, text: text.slice(offset) });
  return parts;
}
