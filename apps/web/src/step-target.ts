import { TicketId, type Workspace } from "@eevee/protocol";
import { type EeveeRef, parseEeveeRef } from "./eevee-links.ts";
import type { ToolStep } from "./transcript.ts";
import { asRecord } from "./transcript-tools.ts";

const slashed = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
const isAbsolute = (path: string) => /^(?:[a-z]:)?\//i.test(path);
const comparable = (path: string) => (/^[a-z]:\//i.test(path) ? path.toLowerCase() : path);

function workspaceFile(path: string, workspaces: readonly Workspace[]) {
  const target = slashed(path);
  if (!isAbsolute(target)) return { path: target.replace(/^(?:\.\/)+/, "") };
  const absolute = comparable(target);
  let deepest = 0;
  let match: Workspace | undefined;
  for (const workspace of workspaces) {
    const root = `${slashed(workspace.path)}/`;
    if (root.length < deepest || !absolute.startsWith(comparable(root))) continue;
    match = root.length === deepest ? undefined : workspace;
    deepest = root.length;
  }
  return match && { path: target.slice(deepest), workspace: match.key };
}

export function fileTarget(
  path: string,
  workspaces: readonly Workspace[],
  start?: number,
  count?: number,
): EeveeRef | undefined {
  const file = workspaceFile(path, workspaces);
  if (!file?.path || file.path.split("/").includes("..")) return undefined;
  return {
    kind: "file",
    ...file,
    ...(start && { start, ...(count && { end: start + count - 1 }) }),
  };
}

export function targetName(target: EeveeRef): string {
  switch (target.kind) {
    case "file":
      return target.path;
    case "ticket":
      return target.ticketId;
    case "worker":
      return target.workerId;
    case "message":
      return target.workerId ? `${target.workerId}/m-${target.entryId}` : `m-${target.entryId}`;
  }
}

export function stepTarget(
  { name, args, details }: Pick<ToolStep, "name" | "args" | "details">,
  workspaces: readonly Workspace[],
): EeveeRef | undefined {
  const text = (key: string) => {
    const value = args?.[key];
    return typeof value === "string" && value ? value : undefined;
  };
  if (name === "read" || name === "edit" || name === "write") {
    const path = text("path");
    if (name === "read" && path?.startsWith("eevee:")) return parseEeveeRef(path);
    const start = name === "read" && typeof args?.offset === "number" ? args.offset : undefined;
    const count = typeof args?.limit === "number" ? args.limit : undefined;
    return path ? fileTarget(path, workspaces, start, count) : undefined;
  }
  if (name === "ticket" || name === "worker") {
    const created = name === "ticket" && args?.action === "open" && asRecord(details).ticketId;
    const id = text("workerId") ?? text("ticketId") ?? (TicketId.is(created) ? created : undefined);
    const ref = id && parseEeveeRef(`eevee:${id}`);
    return ref || undefined;
  }
  return undefined;
}
