import { workspaceKey } from "@eevee/protocol";
import { type EeveeRef, parseEeveeRef } from "./eevee-links.ts";
import type { ToolStep } from "./transcript.ts";

const slashed = (path: string) => path.replaceAll("\\", "/").replace(/\/+$/, "");
const isAbsolute = (path: string) => /^(?:[a-z]:)?\//i.test(path);
const comparable = (path: string) => (/^[a-z]:\//i.test(path) ? path.toLowerCase() : path);

function workspaceFile(path: string, workspaces: readonly string[]) {
  const target = slashed(path);
  if (!isAbsolute(target)) return { path: target.replace(/^(?:\.\/)+/, "") };
  for (const workspace of workspaces) {
    const root = `${slashed(workspace)}/`;
    if (comparable(target).startsWith(comparable(root)))
      return { path: target.slice(root.length), workspace: workspaceKey(workspace) };
  }
  return undefined;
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
  { name, args }: Pick<ToolStep, "name" | "args">,
  workspaces: readonly string[],
): EeveeRef | undefined {
  const text = (key: string) => {
    const value = args?.[key];
    return typeof value === "string" && value ? value : undefined;
  };
  if (name === "read" || name === "edit" || name === "write") {
    const path = text("path");
    if (name === "read" && path?.startsWith("eevee:")) return parseEeveeRef(path);
    const file = path ? workspaceFile(path, workspaces) : undefined;
    if (!file?.path || file.path.startsWith("../")) return undefined;
    const start = name === "read" && typeof args?.offset === "number" ? args.offset : undefined;
    const count = typeof args?.limit === "number" ? args.limit : undefined;
    return {
      kind: "file",
      ...file,
      ...(start && { start, ...(count && { end: start + count - 1 }) }),
    };
  }
  if (name === "ticket" || name === "worker") {
    const id = text("workerId") ?? text("ticketId");
    const ref = id && parseEeveeRef(`eevee:${id}`);
    return ref || undefined;
  }
  return undefined;
}
