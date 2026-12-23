import { isRecord } from "./guards.ts";

type FileOperation = { name: "read" | "write" | "edit"; path: string };

function fileOperation(name: unknown, path: unknown): FileOperation[] {
  if (name !== "read" && name !== "write" && name !== "edit") return [];
  return typeof path === "string" && path ? [{ name, path }] : [];
}

export function recordedFileOps(details: unknown): readonly FileOperation[] {
  if (!isRecord(details)) return [];
  if (Array.isArray(details.fileOps)) {
    return details.fileOps.flatMap((op) => (isRecord(op) ? fileOperation(op.name, op.path) : []));
  }
  if (!Array.isArray(details.calls)) return [];
  return details.calls.flatMap((call) =>
    isRecord(call) && call.status === "ok" && isRecord(call.subject)
      ? fileOperation(call.name, call.subject.path)
      : [],
  );
}
